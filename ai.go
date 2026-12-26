//go:build ai

package main

import (
	"bytes"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

// The ChatGPT side is a small browser extension, written out next to the settings for "Load unpacked".
//
//go:embed extension
var extensionFiles embed.FS

const (
	aiPort = 38457

	wmAIAnswer    = 0x8001 // WM_APP+1
	wmAIError     = 0x8002
	wmAIBegin     = 0x8003
	fallbackTimer = 40 // shows ChatGPT's answer if Phrasly's version doesn't come in time

	aiLogMax = 512 << 10 // the log keeps its newer half once it grows past this
)

var (
	pSendMessageW = user32.NewProc("SendMessageW")

	aiToken    string
	aiLastSeen atomic.Int64 // unix nanos of the extension's last request
	aiExtWant  string       // extension version embedded in this exe
	aiExtSeen  atomic.Value // version the connected extension reports ("" before 1.1.0, "-" until it first asks); differs until Chrome reloads it
	aiNextID   atomic.Int64
	aiCurrent  atomic.Int64 // id of the newest question; older answers are ignored

	aiBeginMu sync.Mutex // one wmAIBegin at a time
	aiBegun   int64      // the id the UI thread gave it; 0 while the bar is locked

	aiMu     sync.Mutex // guards aiAnswer and aiErr, written by HTTP handlers
	aiAnswer aiReply
	aiErr    string

	aiReloadAsked sync.Map // extension versions already asked to reload themselves in this run

	aiLogMu        sync.Mutex
	aiLogStarted   atomic.Int64 // newest question whose arriving answer was logged
	aiRefusedLogAt atomic.Int64 // unix nanos of the last logged refusal, so a busy website can't flood the log

	// UI thread only.
	aiFallbackID    int64 // question whose ChatGPT answer waits for Phrasly's version
	aiFallbackText  string
	aiFallbackShown int64 // question whose ChatGPT answer was shown because Phrasly's version didn't come
	aiShownID       int64
)

type aiReply struct {
	ID    int64  `json:"id"`
	Text  string `json:"text"`
	Done  bool   `json:"done"`
	Error string `json:"error"`
	Debug string `json:"debug"` // page structure sent with an error, written to the log
	// "" for ChatGPT's answer. With a Phrasly humanizer tab open the bar shows no text until Phrasly's version:
	// the extension sends "answering" (no text), "humanize-pending" with ChatGPT's text (shown if Phrasly's
	// version doesn't come in time), "humanizing", then "humanized" with Phrasly's text (many times while it is
	// being written, and Done with the final one), or an error with
	// "humanize" and ChatGPT's text to show instead.
	Stage string `json:"stage"`
}

func aiStart() {
	aiToken = aiLoadToken()
	aiNextID.Store(time.Now().Unix() % 1000000 * 1000)
	aiExtSeen.Store("-")
	var manifest struct{ Version string }
	if b, err := extensionFiles.ReadFile("extension/manifest.json"); err == nil && json.Unmarshal(b, &manifest) == nil {
		aiExtWant = manifest.Version
	}
	aiLog("TeleprompterAI started; it needs extension %s, loaded from %s (Chrome) or %s (Firefox)", aiExtWant,
		aiShortPath(aiExtensionDir(aiChromeDir)), aiShortPath(aiExtensionDir(aiFirefoxDir)))
	if err := aiWriteExtension(); err != nil {
		aiLog("could not write the extension folder: %v", err)
		showToast("Could not write the ChatGPT extension", colorError, 4*time.Second)
	}
	go aiServe()
}

// Appends one line to chatgpt-log.txt (newest last). Safe from any goroutine.
func aiLog(format string, args ...any) {
	p := dataPath("chatgpt-log.txt")
	if p == "" {
		return
	}
	msg := strings.ReplaceAll(strings.TrimRight(fmt.Sprintf(format, args...), "\n"), "\n", "\r\n        ")
	line := time.Now().Format("2006-01-02 15:04:05.000") + "  " + msg + "\r\n"
	aiLogMu.Lock()
	defer aiLogMu.Unlock()
	f, err := os.OpenFile(p, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	f.WriteString(line)
	st, err := f.Stat()
	f.Close()
	if err != nil || st.Size() <= aiLogMax {
		return
	}
	if b, err := os.ReadFile(p); err == nil && len(b) > aiLogMax/2 {
		b = b[len(b)-aiLogMax/2:]
		if i := bytes.IndexByte(b, '\n'); i >= 0 {
			b = b[i+1:]
		}
		os.WriteFile(p, b, 0o644)
	}
}

func aiExtLabel(v string) string {
	if v == "" {
		return "1.0 (too old to report its version)"
	}
	return v
}

// A path with the user's own folder written as %APPDATA%, so a shared log doesn't show the account name.
func aiShortPath(p string) string {
	if appData := os.Getenv("APPDATA"); appData != "" && strings.HasPrefix(strings.ToLower(p), strings.ToLower(appData)) {
		return "%APPDATA%" + p[len(appData):]
	}
	return p
}

func aiMessage(msg uint32, wp, lp uintptr) bool {
	switch msg {
	case wmAIBegin:
		aiBegun = aiBeginTyped()
	case wmAIAnswer:
		aiMu.Lock()
		a := aiAnswer
		aiMu.Unlock()
		aiShowAnswer(a)
	case wmAIError:
		aiMu.Lock()
		e := aiErr
		aiMu.Unlock()
		showToast(e, colorError, 4*time.Second)
		render()
	case wmTimer:
		if wp != fallbackTimer {
			return false
		}
		call(pKillTimer, hMain, fallbackTimer)
		aiShowFallback("Phrasly took too long")
	default:
		return false
	}
	return true
}

// Random per-computer secret shared with the extension, so no website or other app can use the link.
func aiLoadToken() string {
	p := dataPath("ai-token")
	if b, err := os.ReadFile(p); err == nil {
		if t := strings.TrimSpace(string(b)); len(t) == 32 {
			return t
		}
	}
	var r [16]byte
	rand.Read(r[:])
	t := hex.EncodeToString(r[:])
	os.WriteFile(p, []byte(t), 0o600)
	return t
}

// The extension's folder for Chrome, or its twin for Firefox, which needs its own manifest.
func aiExtensionDir(browser string) string {
	p := dataPath("ai-token")
	if p == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(p), browser)
}

const (
	aiChromeDir  = "chatgpt-extension"
	aiFirefoxDir = "firefox-extension"
)

func aiWriteExtension() error {
	chrome, firefox := map[string][]byte{}, map[string][]byte{}
	entries, err := fs.ReadDir(extensionFiles, "extension")
	if err != nil {
		return err
	}
	for _, e := range entries {
		b, err := extensionFiles.ReadFile("extension/" + e.Name())
		if err != nil {
			return err
		}
		switch e.Name() {
		case "manifest.json":
			chrome["manifest.json"] = b
		case "manifest.firefox.json":
			firefox["manifest.json"] = b
		case "firefox.js":
			firefox["firefox.js"] = b
		default:
			chrome[e.Name()], firefox[e.Name()] = b, b
		}
	}
	cfg, _ := json.Marshal(map[string]any{"port": aiPort, "token": aiToken})
	chrome["config.json"], firefox["config.json"] = cfg, cfg
	return errors.Join(aiWriteFiles(aiExtensionDir(aiChromeDir), chrome), aiWriteFiles(aiExtensionDir(aiFirefoxDir), firefox))
}

func aiWriteFiles(dir string, files map[string][]byte) error {
	if dir == "" {
		return errors.New("no settings folder")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	for name, b := range files {
		p := filepath.Join(dir, name)
		if old, err := os.ReadFile(p); err == nil && bytes.Equal(old, b) {
			continue
		}
		if err := os.WriteFile(p, b, 0o644); err != nil {
			return err
		}
	}
	return nil
}

func aiPostError(msg string) {
	aiMu.Lock()
	aiErr = msg
	aiMu.Unlock()
	call(pPostMessageW, hMain, wmAIError, 0, 0)
}

func aiServe() {
	mux := http.NewServeMux()
	mux.HandleFunc("/wait", aiPingHandler)
	mux.HandleFunc("/begin", aiBeginHandler)
	mux.HandleFunc("/answer", aiAnswerHandler)
	mux.HandleFunc("/log", aiLogHandler)
	mux.HandleFunc("/ping", aiPingHandler)
	addr := "127.0.0.1:" + strconv.Itoa(aiPort)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		aiLog("cannot listen on %s, so the browser cannot connect: %v", addr, err)
		aiPostError("ChatGPT link failed: port " + strconv.Itoa(aiPort) + " is busy")
		return
	}
	aiLog("waiting for the browser extension on %s", addr)
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	if err := srv.Serve(ln); err != nil {
		aiLog("connection to the browser stopped: %v", err)
		aiPostError("ChatGPT link stopped")
	}
}

func aiAuthorized(w http.ResponseWriter, r *http.Request) bool {
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-TP-Token")), []byte(aiToken)) != 1 {
		now := time.Now().UnixNano()
		if last := aiRefusedLogAt.Load(); now-last > int64(time.Minute) && aiRefusedLogAt.CompareAndSwap(last, now) {
			aiLog("refused a request without the right key (%s %s, origin %q); an extension loaded from another folder would cause this",
				r.Method, r.URL.Path, r.Header.Get("Origin"))
		}
		http.Error(w, "forbidden", http.StatusForbidden)
		return false
	}
	if prev := aiLastSeen.Swap(time.Now().UnixNano()); time.Since(time.Unix(0, prev)) > 45*time.Second {
		aiLog("browser extension connected")
	}
	return true
}

// The extension checks in every 10s. If it isn't the version this app carries, a 409 makes it reload itself, picking up
// the copy aiStart wrote. Asked once per version, so an extension loaded from some other folder can't loop. Versions
// before 1.6.0 ask for screenshots on /wait instead; there are none any more, so they only get the update.
func aiPingHandler(w http.ResponseWriter, r *http.Request) {
	if !aiAuthorized(w, r) {
		return
	}
	ver := r.Header.Get("X-TP-Ext")
	if aiExtSeen.Swap(ver) != ver {
		aiLog("the browser is running extension %s; this app needs %s", aiExtLabel(ver), aiExtWant)
	}
	if ver != aiExtWant && ver != "" {
		if _, asked := aiReloadAsked.LoadOrStore(ver, true); !asked {
			aiLog("asking the browser to load extension %s from disk in place of %s", aiExtWant, ver)
			w.WriteHeader(http.StatusConflict)
			return
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// The user typed a question into ChatGPT: it gets the next id, and its answer comes through /answer.
// Replies 204 while the bar is locked, and the extension then leaves the question alone.
func aiBeginHandler(w http.ResponseWriter, r *http.Request) {
	if !aiAuthorized(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	aiBeginMu.Lock()
	call(pSendMessageW, hMain, wmAIBegin, 0, 0)
	id := aiBegun
	aiBeginMu.Unlock()
	if id == 0 {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]int64{"id": id})
}

// UI thread only.
func aiBeginTyped() int64 {
	if locked {
		aiLog("a question typed in ChatGPT was left alone: the password has not been entered yet")
		showToast("Enter the password first", colorWarn, 2*time.Second)
		render()
		return 0
	}
	id := aiNextID.Add(1)
	aiCurrent.Store(id)
	aiLog("question #%d typed in ChatGPT", id)
	autoActive, moreComing = false, false // the previous answer stops moving; the new one starts it again
	showToast("Asking ChatGPT...", colorAccent, 3*time.Second)
	render()
	return id
}

func aiAnswerHandler(w http.ResponseWriter, r *http.Request) {
	if !aiAuthorized(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	var a aiReply
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<20)).Decode(&a); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	switch {
	case a.Error != "" && a.Stage == "humanize":
		aiLog("question #%d: Phrasly could not humanize the answer: %s", a.ID, a.Error)
		if a.Debug != "" {
			aiLog("Phrasly page at that moment:\n%s", a.Debug)
		}
	case a.Error != "":
		aiLog("question #%d failed in the browser: %s", a.ID, a.Error)
		if a.Debug != "" {
			aiLog("ChatGPT page at that moment:\n%s", a.Debug)
		}
	case a.Stage == "answering":
		aiLog("question #%d: ChatGPT is answering; the bar waits for Phrasly's version", a.ID)
	case a.Stage == "humanize-pending":
		aiLog("question #%d: ChatGPT answered (%d characters); waiting up to %s for Phrasly's version", a.ID,
			utf8.RuneCountInString(a.Text), aiFallbackWait(a.Text))
	case a.Stage == "humanizing":
		aiLog("question #%d: Phrasly is humanizing the answer", a.ID)
	case a.Stage == "humanized" && !a.Done: // still being written; the extension logs the start of it
	case a.Stage == "humanized":
		aiLog("question #%d humanized by Phrasly: %d characters", a.ID, utf8.RuneCountInString(a.Text))
	case a.Done:
		aiLog("question #%d answered: %d characters", a.ID, utf8.RuneCountInString(a.Text))
	case aiLogStarted.Swap(a.ID) != a.ID:
		aiLog("question #%d: answer arriving in the bar", a.ID)
	}
	if a.ID != aiCurrent.Load() {
		if a.Done || a.Error != "" {
			aiLog("question #%d: answer not shown, a newer question was asked", a.ID)
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	aiMu.Lock()
	aiAnswer = a
	aiMu.Unlock()
	call(pPostMessageW, hMain, wmAIAnswer, 0, 0)
	w.WriteHeader(http.StatusNoContent)
}

// Progress lines from the extension, so the steps inside ChatGPT are in the same log.
func aiLogHandler(w http.ResponseWriter, r *http.Request) {
	if !aiAuthorized(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	var m struct {
		Line string `json:"line"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&m); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	aiLog("  browser: %s", m.Line)
	w.WriteHeader(http.StatusNoContent)
}

// A "ChatGPT is answering..." or "Humanizing..." note goes once the answer is in the bar.
func clearStatusToast() {
	if toast == "ChatGPT is answering..." || toast == "Humanizing..." {
		toastUntil = time.Time{}
		render()
	}
}

// How long ChatGPT's answer waits for Phrasly's version: longer answers take Phrasly longer.
func aiFallbackWait(text string) time.Duration {
	words := len(strings.Fields(text))
	return min(45*time.Second+time.Duration(words)*50*time.Millisecond, 90*time.Second)
}

// Shows ChatGPT's answer when Phrasly's version won't come: refused, failed, or too slow.
func aiShowFallback(why string) {
	id := aiFallbackID
	if id == 0 || id != aiCurrent.Load() || aiFallbackText == "" {
		return
	}
	aiFallbackID, aiFallbackShown = 0, id
	aiLog("question #%d: %s; showing ChatGPT's answer", id, why)
	if !locked {
		if aiShownID == id { // some of Phrasly's version is being read already
			showText(continueShown(aiFallbackText), true)
			moreComing = false // no note over the words being read; the log has it
		} else {
			showText(aiFallbackText, false)
			showToast(why, colorWarn, 4*time.Second)
		}
		aiShownID = id
		if !autoActive {
			autoStart()
		}
		render()
	}
}

var wordRE = regexp.MustCompile(`\S+`)

// The part of a text still being written that is whole sentences.
func wholeSentences(s string) string {
	end, prevEnd := 0, false
	for i, r := range s {
		if r == '\n' || prevEnd && r == ' ' {
			end = i
		}
		prevEnd = strings.ContainsRune(".!?؟…", r)
	}
	return strings.TrimSpace(s[:end])
}

// Whether s is the shown text with more after it.
func continues(s, shown string) bool {
	a, b := strings.Fields(s), strings.Fields(shown)
	return len(a) > len(b) && slices.Equal(a[:len(b)], b)
}

// The final text for the bar: the shown one up to what is in view, then the final one from the same place on.
func continueShown(final string) string {
	return splice(text, final, wordsInUse())
}

// The first keep words of shown, then the rest of final. Where that starts in final is told by the words around the
// cut: the last three kept, or else the next three; and if Phrasly changed both, by counting sentences.
func splice(shown, final string, keep int) string {
	a, b := wordRE.FindAllStringIndex(shown, -1), wordRE.FindAllStringIndex(final, -1)
	keep = min(keep, len(a))
	if keep == 0 {
		return final
	}
	find := func(at int) int { // where shown's three words from at are in final, nearest first; -1 if nowhere
		if at < 0 || at+3 > len(a) {
			return -1
		}
		for d := range len(a) + len(b) {
			for _, j := range [2]int{at - d, at + d} {
				if j < 0 || j+3 > len(b) {
					continue
				}
				k := 0
				for k < 3 && shown[a[at+k][0]:a[at+k][1]] == final[b[j+k][0]:b[j+k][1]] {
					k++
				}
				if k == 3 {
					return j
				}
			}
		}
		return -1
	}
	head := shown[:a[keep-1][1]]
	if j := find(keep - 3); j >= 0 {
		return head + final[b[j+2][1]:]
	}
	if j := find(keep); j >= 0 {
		return head + "\n" + final[b[j][0]:]
	}
	count := func(s string) (n int) {
		for _, p := range pieces(s) {
			if p.sentenceStart {
				n++
			}
		}
		return n
	}
	var rest strings.Builder
	n := 0
	for _, p := range pieces(final) {
		if p.sentenceStart {
			n++
		}
		if n > count(head) {
			rest.WriteString(strings.Replace(p.text, separator, "\n", 1))
		}
	}
	return strings.TrimSpace(head + "\n" + rest.String())
}

func aiShowAnswer(a aiReply) {
	if locked || a.ID != aiCurrent.Load() {
		if (a.Done || a.Error != "") && locked {
			aiLog("question #%d: answer not shown, the bar is locked", a.ID)
		}
		return
	}
	if (a.Stage == "humanized" || a.Stage == "humanize") && a.ID == aiFallbackShown {
		aiLog("question #%d: Phrasly's reply came after ChatGPT's answer was shown; the bar keeps that", a.ID)
		return
	}
	switch {
	case a.Stage == "humanize-pending":
		aiFallbackID, aiFallbackText = a.ID, a.Text
		call(pSetTimer, hMain, fallbackTimer, uintptr(aiFallbackWait(a.Text).Milliseconds()), 0)
		return
	case a.Error != "" && a.Stage == "humanize":
		// Phrasly couldn't humanize it, so the bar shows ChatGPT's answer after all.
		call(pKillTimer, hMain, fallbackTimer)
		if strings.TrimSpace(a.Text) != "" {
			aiFallbackID, aiFallbackText = a.ID, a.Text
		}
		aiShowFallback("Phrasly: " + a.Error)
		return
	case a.Error != "":
		showToast("ChatGPT: "+a.Error, colorError, 5*time.Second)
		render()
		return
	case a.Stage == "answering":
		showToast("ChatGPT is answering...", colorAccent, 30*time.Second)
		render()
		return
	case a.Stage == "humanizing":
		showToast("Humanizing...", colorAccent, 60*time.Second)
		render()
		return
	case strings.TrimSpace(a.Text) == "":
		return
	case a.Stage == "humanized":
		// While Phrasly writes, whole sentences only, each added after those shown. Phrasly may go back and change
		// words: what has been read or is in view stays as it is, and the final text takes over after that.
		growing := a.ID == aiShownID
		if !a.Done {
			if a.ID == aiFallbackID { // it is coming: wait on
				call(pSetTimer, hMain, fallbackTimer, uintptr(aiFallbackWait(a.Text).Milliseconds()), 0)
			}
			a.Text = wholeSentences(a.Text)
			if growing && !continues(a.Text, text) || !growing && len(strings.Fields(a.Text)) < 12 {
				return
			}
		} else if growing {
			a.Text = continueShown(a.Text)
		}
		showText(a.Text, growing)
		aiShownID = a.ID
		moreComing = !a.Done
		if !autoActive {
			autoStart()
		}
		clearStatusToast()
		if a.Done {
			call(pKillTimer, hMain, fallbackTimer)
			aiFallbackID = 0
			if !growing {
				showToast("Humanized", colorAccent, 2*time.Second)
			}
		}
		render()
		return
	}
	showText(a.Text, a.ID == aiShownID)
	aiShownID = a.ID
	if a.Done { // ChatGPT's final answer: no Phrasly humanizer open, too short for Phrasly, or its tab was closed
		if a.ID == aiFallbackID {
			call(pKillTimer, hMain, fallbackTimer)
			aiFallbackID = 0
		}
		clearStatusToast()
		autoStart()
	}
}
