//go:build !windows

package main

// Не-Windows реализация — для тестов и разработки в Linux/WSL: «Проводник» и
// «диалог выбора папки» — внешние программы из конфига (в тестах — подделки).

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
)

var platformName = runtime.GOOS

func prepareChild(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func killTree(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM); err != nil {
		_ = cmd.Process.Kill()
	}
}

// systemLang — язык из переменных окружения (LC_ALL, LC_MESSAGES, LANG).
func systemLang() string {
	for _, k := range []string{"LC_ALL", "LC_MESSAGES", "LANG"} {
		if v := os.Getenv(k); v != "" && v != "C" && v != "POSIX" {
			return v
		}
	}
	return "en"
}

func isAbsUserDir(p string) bool { return filepath.IsAbs(p) && !strings.ContainsAny(p, "\x00\n\r") }

func reveal(cfg Config, lang, path string) (bool, string) {
	var args []string
	if st, err := os.Stat(path); err == nil && !st.IsDir() {
		args = []string{"/select,", path}
	} else if st, err := os.Stat(filepath.Dir(path)); err == nil && st.IsDir() {
		args = []string{filepath.Dir(path)}
	} else {
		return false, L(lang, "revealMissing")
	}
	if cfg.Explorer == "" {
		return false, L(lang, "explorerOnlyWin")
	}
	_ = exec.Command(cfg.Explorer, args...).Run()
	return true, ""
}

func pickFolder(cfg Config, lang, initial, subfolder string) map[string]any {
	if !isAbsUserDir(initial) {
		initial = defaultOutDir(cfg, subfolder)
	}
	if cfg.PowerShell == "" {
		return errMsg(L(lang, "pickerOnlyWin"))
	}
	cmd := exec.Command(cfg.PowerShell, "-EncodedCommand", "test")
	cmd.Env = append(os.Environ(), "SIL_INITIAL="+initial)
	out, err := cmd.Output()
	if err != nil && len(out) == 0 {
		return errMsg(L(lang, "pickerFailed", err.Error()))
	}
	return pickedResult(lang, strings.TrimSpace(string(out)))
}
