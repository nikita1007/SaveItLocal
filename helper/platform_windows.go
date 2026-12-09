//go:build windows

package main

import (
	"context"
	"encoding/base64"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"

	"golang.org/x/sys/windows"
)

const platformName = "windows"

const createNoWindow = 0x08000000

// prepareChild — дочерние программы (yt-dlp, ffmpeg) без мигающих окон консоли.
func prepareChild(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
}

// killTree — yt-dlp запускает ffmpeg; taskkill /T завершает всё дерево процессов.
func killTree(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	k := exec.Command("taskkill", "/PID", strconv.Itoa(cmd.Process.Pid), "/T", "/F")
	prepareChild(k)
	if err := k.Run(); err != nil {
		_ = cmd.Process.Kill()
	}
}

var winDir = regexp.MustCompile(`^[A-Za-z]:\\[^<>"|?*\x00-\x1f]*$`)

func isAbsUserDir(p string) bool { return winDir.MatchString(p) }

// systemLang — первый из предпочитаемых языков интерфейса Windows («ru-RU», «en-US»…).
func systemLang() string {
	if langs, err := windows.GetUserPreferredUILanguages(windows.MUI_LANGUAGE_NAME); err == nil && len(langs) > 0 {
		return langs[0]
	}
	return "en"
}

func explorerPath(cfg Config) string {
	if cfg.Explorer != "" {
		return cfg.Explorer
	}
	return filepath.Join(os.Getenv("SystemRoot"), "explorer.exe")
}

// reveal — Проводник с выделенным файлом; если файла уже нет — хотя бы его папка.
func reveal(cfg Config, lang, path string) (bool, string) {
	exe := explorerPath(cfg)
	var cmdLine string
	if st, err := os.Stat(path); err == nil && !st.IsDir() {
		// Проводник разбирает именно /select,"путь" — обычное экранирование Go дало бы
		// "/select,путь" целиком в кавычках, и Проводник открыл бы «Документы».
		cmdLine = `explorer.exe /select,"` + path + `"`
	} else if st, err := os.Stat(filepath.Dir(path)); err == nil && st.IsDir() {
		cmdLine = `explorer.exe "` + filepath.Dir(path) + `"`
	} else {
		return false, L(lang, "revealMissing")
	}
	cmd := exec.Command(exe)
	cmd.SysProcAttr = &syscall.SysProcAttr{CmdLine: cmdLine}
	if err := cmd.Start(); err != nil {
		return false, L(lang, "revealFailed", err.Error())
	}
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	select { // explorer.exe сразу передаёт запрос оболочке и выходит (код 1 — тоже успех)
	case <-done:
	case <-time.After(20 * time.Second):
	}
	return true, ""
}

// Стандартный диалог выбора папки Windows. Владелец — невидимая форма «поверх всех окон»,
// иначе диалог открывается за окном браузера.
const pickFolderPS = `
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = $env:SIL_TITLE
$d.ShowNewFolderButton = $true
if ($env:SIL_INITIAL -and (Test-Path -LiteralPath $env:SIL_INITIAL -PathType Container)) { $d.SelectedPath = $env:SIL_INITIAL }
if ($env:SIL_DRYRUN) { [Console]::Out.Write($d.SelectedPath); exit 0 }
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }
$owner.Dispose()
`

func powershellPath(cfg Config) string {
	if cfg.PowerShell != "" {
		return cfg.PowerShell
	}
	return filepath.Join(os.Getenv("SystemRoot"), `System32\WindowsPowerShell\v1.0\powershell.exe`)
}

func encodePS(script string) string {
	u := utf16.Encode([]rune(script))
	b := make([]byte, len(u)*2)
	for i, c := range u {
		b[i*2] = byte(c)
		b[i*2+1] = byte(c >> 8)
	}
	return base64.StdEncoding.EncodeToString(b)
}

func pickFolder(cfg Config, lang, initial, subfolder string) map[string]any {
	if !isAbsUserDir(initial) {
		initial = defaultOutDir(cfg, subfolder)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, powershellPath(cfg), "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass",
		"-EncodedCommand", encodePS(pickFolderPS))
	cmd.Env = append(os.Environ(), "SIL_INITIAL="+initial, "SIL_TITLE="+L(lang, "pickerTitle"))
	if os.Getenv("SAVEITLOCAL_DRYRUN") != "" {
		cmd.Env = append(cmd.Env, "SIL_DRYRUN=1")
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
	out, err := cmd.Output()
	if err != nil && len(out) == 0 {
		return errMsg(L(lang, "pickerFailed", err.Error()))
	}
	return pickedResult(lang, strings.TrimSpace(strings.TrimPrefix(string(out), "\ufeff")))
}
