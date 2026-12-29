//go:build windows

// FirefoxKeep makes Firefox load Teleprompter's extension by itself each time it starts. A normal Firefox forgets an
// unsigned extension when it closes. This uses Firefox's own startup configuration (AutoConfig): two files in its
// program folder. "FirefoxKeep.exe remove" deletes them.
package main

import (
	_ "embed"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

//go:embed teleprompter.cfg
var cfg []byte

//go:embed teleprompter.js
var pref []byte

var (
	pMessageBox   = syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW")
	pShellExecute = syscall.NewLazyDLL("shell32.dll").NewProc("ShellExecuteW")
)

func utf16(s string) *uint16 { p, _ := syscall.UTF16PtrFromString(s); return p }

func main() {
	mode, admin := "add", false
	for _, a := range os.Args[1:] {
		switch a {
		case "remove":
			mode = a
		case "admin":
			admin = true
		}
	}
	msg, err := run(mode)
	if errors.Is(err, os.ErrPermission) && !admin {
		if err = elevate(mode); err == nil {
			return // the copy with permission shows the result
		}
	}
	icon := uintptr(0x40) // information
	if err != nil {
		msg, icon = "Nothing was changed: "+err.Error(), 0x10
	}
	pMessageBox.Call(0, uintptr(unsafe.Pointer(utf16(msg))), uintptr(unsafe.Pointer(utf16("Teleprompter for Firefox"))), icon)
}

// The files in one Firefox folder. The one in defaults\pref makes Firefox look for the other.
func filesIn(dir string) (cfgFile, prefFile string) {
	return filepath.Join(dir, "teleprompter.cfg"), filepath.Join(dir, "defaults", "pref", "teleprompter.js")
}

func run(mode string) (string, error) {
	dirs := firefoxDirs()
	if len(dirs) == 0 {
		return "", errors.New("Firefox was not found. The Microsoft Store version can't be used for this.")
	}
	if mode == "remove" {
		for _, d := range dirs {
			if _, err := remove(d); err != nil {
				return "", err
			}
		}
		return "Removed. Firefox no longer loads the extension by itself.\n\n" + strings.Join(dirs, "\n"), nil
	}
	dir := dirs[0]
	if err := add(dir); err != nil {
		return "", err
	}
	msg := "Done. Close Firefox completely and open it again.\nThe extension now loads by itself every time.\n\n" + dir
	if isOther(dir) {
		msg += "\n\nThis is not the normal Firefox: that one was not found on this computer."
	}
	// The extension must be on in one browser only.
	for _, d := range dirs[1:] {
		if had, err := remove(d); err != nil {
			return "", err
		} else if had {
			msg += "\n\nTaken out of: " + d
		}
	}
	return msg, nil
}

func remove(dir string) (had bool, err error) {
	cfgFile, prefFile := filesIn(dir)
	for _, f := range []string{prefFile, cfgFile} { // the pref file first: Firefox won't start if it names a missing file
		if err := os.Remove(f); err == nil {
			had = true
		} else if !errors.Is(err, os.ErrNotExist) {
			return had, err
		}
	}
	return had, nil
}

func add(dir string) error {
	cfgFile, prefFile := filesIn(dir)
	// Firefox reads only one startup configuration; one from somebody else stays as it is.
	files, _ := filepath.Glob(filepath.Join(filepath.Dir(prefFile), "*.js"))
	for _, f := range files {
		if b, err := os.ReadFile(f); err == nil && !strings.EqualFold(f, prefFile) && strings.Contains(string(b), "general.config.filename") {
			return errors.New("Firefox already has a startup configuration in " + f)
		}
	}
	if err := os.MkdirAll(filepath.Dir(prefFile), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(cfgFile, cfg, 0o644); err != nil {
		return err
	}
	return os.WriteFile(prefFile, pref, 0o644)
}

func elevate(mode string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	r, _, _ := pShellExecute.Call(0, uintptr(unsafe.Pointer(utf16("runas"))), uintptr(unsafe.Pointer(utf16(exe))),
		uintptr(unsafe.Pointer(utf16(mode+" admin"))), 0, 1)
	if r <= 32 {
		return errors.New("Windows permission wasn't given.")
	}
	return nil
}

// Developer Edition, Beta or Nightly, which can be installed next to the normal Firefox.
func isOther(dir string) bool {
	l := strings.ToLower(dir)
	return strings.Contains(l, "developer") || strings.Contains(l, "nightly") || strings.Contains(l, "beta")
}

// Every Firefox folder found, the normal Firefox first. The registry's "App Paths" names whichever was installed last.
func firefoxDirs() []string {
	const (
		appPath = `SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\firefox.exe`
		mozilla = `SOFTWARE\Mozilla\Mozilla Firefox`
	)
	var all []string
	for _, v := range []string{"ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"} {
		if p := os.Getenv(v); p != "" {
			all = append(all, filepath.Join(p, "Mozilla Firefox"))
		}
	}
	for _, root := range []syscall.Handle{syscall.HKEY_LOCAL_MACHINE, syscall.HKEY_CURRENT_USER} {
		if v := regString(root, mozilla, "CurrentVersion"); v != "" {
			all = append(all, regString(root, mozilla+`\`+v+`\Main`, "Install Directory"))
		}
		all = append(all, regString(root, appPath, "Path"))
	}
	if p := os.Getenv("ProgramFiles"); p != "" {
		all = append(all, filepath.Join(p, "Firefox Developer Edition"))
	}
	var normal, other []string
	seen := map[string]bool{}
	for _, d := range all {
		if d == "" {
			continue
		}
		d = filepath.Clean(d)
		if _, err := os.Stat(filepath.Join(d, "firefox.exe")); err != nil || seen[strings.ToLower(d)] {
			continue
		}
		seen[strings.ToLower(d)] = true
		if isOther(d) {
			other = append(other, d)
		} else {
			normal = append(normal, d)
		}
	}
	return append(normal, other...)
}

func regString(root syscall.Handle, key, name string) string {
	var h syscall.Handle
	if syscall.RegOpenKeyEx(root, utf16(key), 0, syscall.KEY_READ, &h) != nil {
		return ""
	}
	defer syscall.RegCloseKey(h)
	var buf [1024]uint16
	n, typ := uint32(len(buf)*2), uint32(0)
	if syscall.RegQueryValueEx(h, utf16(name), nil, &typ, (*byte)(unsafe.Pointer(&buf[0])), &n) != nil || typ != syscall.REG_SZ {
		return ""
	}
	return syscall.UTF16ToString(buf[:n/2])
}
