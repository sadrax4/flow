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

func run(mode string) (string, error) {
	dir := firefoxDir()
	if dir == "" {
		return "", errors.New("Firefox was not found. The Microsoft Store version can't be used for this.")
	}
	prefs := filepath.Join(dir, "defaults", "pref")
	cfgFile, prefFile := filepath.Join(dir, "teleprompter.cfg"), filepath.Join(prefs, "teleprompter.js")
	if mode == "remove" {
		// The pref file first: without it Firefox doesn't look for the other one.
		for _, f := range []string{prefFile, cfgFile} {
			if err := os.Remove(f); err != nil && !errors.Is(err, os.ErrNotExist) {
				return "", err
			}
		}
		return "Removed. Firefox no longer loads the extension by itself.\n\n" + dir, nil
	}
	// Firefox reads only one startup configuration; one from somebody else stays as it is.
	files, _ := filepath.Glob(filepath.Join(prefs, "*.js"))
	for _, f := range files {
		if b, err := os.ReadFile(f); err == nil && !strings.EqualFold(f, prefFile) && strings.Contains(string(b), "general.config.filename") {
			return "", errors.New("Firefox already has a startup configuration in " + f)
		}
	}
	if err := os.MkdirAll(prefs, 0o755); err != nil {
		return "", err
	}
	// The pref file last: Firefox won't start if it names a file that isn't there.
	if err := os.WriteFile(cfgFile, cfg, 0o644); err != nil {
		return "", err
	}
	if err := os.WriteFile(prefFile, pref, 0o644); err != nil {
		return "", err
	}
	return "Done. Close Firefox completely and open it again.\nThe extension now loads by itself every time.\n\n" + dir, nil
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

func firefoxDir() string {
	const appPath = `SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\firefox.exe`
	dirs := []string{regString(syscall.HKEY_LOCAL_MACHINE, appPath, "Path"), regString(syscall.HKEY_CURRENT_USER, appPath, "Path")}
	for _, v := range []string{"ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"} {
		if p := os.Getenv(v); p != "" {
			dirs = append(dirs, filepath.Join(p, "Mozilla Firefox"))
		}
	}
	for _, d := range dirs {
		if d == "" {
			continue
		}
		if _, err := os.Stat(filepath.Join(d, "firefox.exe")); err == nil {
			return filepath.Clean(d)
		}
	}
	return ""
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
