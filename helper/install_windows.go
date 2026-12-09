//go:build windows

package main

// Установка и удаление для текущего пользователя, без прав администратора:
// %LOCALAPPDATA%\SaveItLocal, ключи в HKCU, запись в «Приложения» Windows.

import (
	"embed"
	"encoding/json"
	"fmt"
	"html"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

//go:embed all:payload
var payload embed.FS

const (
	appName      = "SaveItLocal"
	hostName     = "com.saveitlocal.ytdlp"
	exeName      = "saveitlocal.exe"
	uninstallKy  = `Software\Microsoft\Windows\CurrentVersion\Uninstall\SaveItLocal`
	removeScript = "SaveItLocal-Remove.cmd"
)

// Браузеры на Chromium ищут хост по своему ключу в HKCU.
var browserKeys = []string{
	`Software\Google\Chrome`,
	`Software\Chromium`,
	`Software\BraveSoftware\Brave-Browser`,
	`Software\Microsoft\Edge`,
	`Software\Vivaldi`,
	`Software\Opera Software`,
}

// Переменные SAVEITLOCAL_* — только для проверочной установки в отдельную папку:
// INSTALL_DIR — куда ставить, NO_REGISTRY — не трогать реестр, SKIP_DEPS — не скачивать
// компоненты, NO_OPEN — не открывать инструкцию и не ждать Enter.
func installDir() string {
	if d := os.Getenv("SAVEITLOCAL_INSTALL_DIR"); d != "" {
		return d
	}
	return filepath.Join(os.Getenv("LOCALAPPDATA"), appName)
}

func testFlag(name string) bool { return os.Getenv("SAVEITLOCAL_"+name) != "" }

func consoleUTF8() {
	_ = windows.SetConsoleOutputCP(65001)
	_ = windows.SetConsoleCP(65001)
}

func say(format string, a ...any) { fmt.Printf(format+"\n", a...) }

func waitEnter() {
	if testFlag("NO_OPEN") {
		return
	}
	fmt.Print("\n" + L(setupLang, "pressEnter"))
	var s string
	_, _ = fmt.Scanln(&s)
}

func messageBox(text string, flags uint32) int32 {
	t, _ := windows.UTF16PtrFromString(text)
	c, _ := windows.UTF16PtrFromString(appName)
	r, _ := windows.MessageBox(0, t, c, flags)
	return r
}

func runInstall() int {
	consoleUTF8()
	dir := installDir()
	bin := filepath.Join(dir, "bin")
	setupLang = systemLang()
	tr := func(key string, args ...any) string { return L(setupLang, key, args...) }
	say("%s", tr("setupTitle"))
	say("%s\n", tr("setupFolder", dir))
	fail := func(step string, err error) int {
		say("\n%s", tr("setupError", tr(step), err))
		say("%s", tr("setupCheckNet"))
		waitEnter()
		return 1
	}

	say("%s", tr("step1"))
	for _, d := range []string{dir, bin, filepath.Join(dir, "logs")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return fail("stepFolders", err)
		}
	}
	exe, err := copySelf(dir)
	if err != nil {
		return fail("stepCopy", err)
	}
	// скрипт полного удаления — рядом с программой (его же вызывает «Приложения» Windows)
	if data, err := payload.ReadFile("payload/" + removeScript); err == nil {
		_ = os.WriteFile(filepath.Join(dir, removeScript), data, 0o644)
	}
	extDir := filepath.Join(dir, "extension")
	extID, err := writeExtension(extDir)
	if err != nil {
		return fail("stepExtension", err)
	}

	say("%s", tr("step2"))
	for _, d := range deps {
		if testFlag("SKIP_DEPS") {
			say("%s", tr("depSkipped", d.Name))
			continue
		}
		target := filepath.Join(bin, d.Target)
		if _, err := os.Stat(target); err == nil {
			say("%s", tr("depPresent", d.Name))
			continue
		}
		name := d.Name
		err := installDep(d, bin, func(done, total int64) {
			if total > 0 {
				fmt.Print("\r" + tr("depProgress", name, mb(done), mb(total), done*100/total))
			} else {
				fmt.Print("\r" + tr("depProgressNoSize", name, mb(done)))
			}
		})
		fmt.Println()
		if err != nil {
			return fail(d.Name, err)
		}
		say("%s", tr("depDone", d.Name))
	}

	say("%s", tr("step3"))
	downloads, err := windows.KnownFolderPath(windows.FOLDERID_Downloads, 0)
	if err != nil {
		downloads = filepath.Join(os.Getenv("USERPROFILE"), "Downloads")
	}
	cfg := Config{
		YtDlp:      filepath.Join(bin, "yt-dlp.exe"),
		JSRuntime:  "deno:" + filepath.Join(bin, "deno.exe"),
		FFmpeg:     bin,
		OutDir:     downloads,
		LogDir:     filepath.Join(dir, "logs"),
		AutoUpdate: true,
	}
	if err := writeJSON(filepath.Join(dir, "config.json"), cfg); err != nil {
		return fail("config.json", err)
	}
	// после ручной переустановки сразу проверим обновление yt-dlp
	os.Remove(filepath.Join(bin, ".yt-dlp-updated"))

	say("%s", tr("step4"))
	manifest := filepath.Join(dir, hostName+".json")
	if err := writeJSON(manifest, map[string]any{
		"name":            hostName,
		"description":     tr("hostDescription"),
		"path":            exe,
		"type":            "stdio",
		"allowed_origins": []string{"chrome-extension://" + extID + "/"},
	}); err != nil {
		return fail("stepManifest", err)
	}
	if testFlag("NO_REGISTRY") {
		say("%s", tr("registrySkipped"))
	} else {
		for _, b := range browserKeys {
			if err := setDefault(b+`\NativeMessagingHosts\`+hostName, manifest); err != nil {
				return fail("stepRegistry", err)
			}
		}
		if err := writeUninstallEntry(dir, exe); err != nil {
			return fail("stepUninstall", err)
		}
	}

	say("%s", tr("step5"))
	guide, err := writeGuide(dir, extDir, normLang(setupLang))
	if err == nil && !testFlag("NO_OPEN") {
		copyToClipboard(extDir)
		say("\n%s", tr("addExtension"))
		say("%s", tr("pathCopied", extDir))
		openFile(guide)
	}
	waitEnter()
	return 0
}

func mb(n int64) float64 { return float64(n) / (1 << 20) }

// copySelf — кладёт этот .exe в папку установки (если запущен не оттуда).
func copySelf(dir string) (string, error) {
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	dst := filepath.Join(dir, exeName)
	if strings.EqualFold(filepath.Clean(self), filepath.Clean(dst)) {
		return dst, nil
	}
	data, err := os.ReadFile(self)
	if err != nil {
		return "", err
	}
	tmp := dst + ".new"
	if err := os.WriteFile(tmp, data, 0o755); err != nil {
		return "", err
	}
	// работающий хост (браузер его держит) перезаписать нельзя, а переименовать — можно
	return dst, replaceFile(tmp, dst)
}

// writeExtension — распаковывает расширение и возвращает его ID (из ключа в manifest.json).
func writeExtension(extDir string) (string, error) {
	root := "payload/extension"
	wanted := map[string]bool{}
	err := fs.WalkDir(payload, root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel := strings.TrimPrefix(p, root+"/")
		wanted[filepath.FromSlash(rel)] = true
		data, err := payload.ReadFile(p)
		if err != nil {
			return err
		}
		dst := filepath.Join(extDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return err
		}
		return os.WriteFile(dst, data, 0o644)
	})
	if err != nil {
		return "", err
	}
	// лишние файлы прошлой версии убираем, саму папку оставляем — браузер загружает её по пути
	_ = filepath.WalkDir(extDir, func(p string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if rel, e := filepath.Rel(extDir, p); e == nil && !wanted[rel] {
				os.Remove(p)
			}
		}
		return nil
	})
	var m struct {
		Key string `json:"key"`
	}
	data, err := os.ReadFile(filepath.Join(extDir, "manifest.json"))
	if err != nil {
		return "", err
	}
	if err := json.Unmarshal(data, &m); err != nil {
		return "", err
	}
	return extensionID(m.Key)
}

func writeJSON(path string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(data, '\n'), 0o644)
}

func setDefault(key, value string) error {
	k, _, err := registry.CreateKey(registry.CURRENT_USER, key, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	return k.SetStringValue("", value)
}

func writeUninstallEntry(dir, exe string) error {
	k, _, err := registry.CreateKey(registry.CURRENT_USER, uninstallKy, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	size := uint32(dirSize(dir) / 1024)
	for name, v := range map[string]string{
		"DisplayName":     "SaveItLocal",
		"DisplayVersion":  hostVersion,
		"Publisher":       "SaveItLocal",
		"InstallLocation": dir,
		"DisplayIcon":     exe,
		"UninstallString": `"` + exe + `" uninstall`,
	} {
		if err := k.SetStringValue(name, v); err != nil {
			return err
		}
	}
	_ = k.SetDWordValue("NoModify", 1)
	_ = k.SetDWordValue("NoRepair", 1)
	_ = k.SetDWordValue("EstimatedSize", size)
	return nil
}

func dirSize(dir string) int64 {
	var n int64
	_ = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if info, e := d.Info(); e == nil {
				n += info.Size()
			}
		}
		return nil
	})
	return n
}

func writeGuide(dir, extDir, lang string) (string, error) {
	tpl, err := payload.ReadFile("payload/guide.html")
	if err != nil {
		return "", err
	}
	out := strings.ReplaceAll(string(tpl), "{{EXT_PATH}}", html.EscapeString(extDir))
	out = strings.ReplaceAll(out, "{{LANG}}", lang)
	// прежнее русское имя файла инструкции (до локализации) — убираем
	os.Remove(filepath.Join(dir, "Как добавить расширение.html"))
	p := filepath.Join(dir, "guide.html")
	return p, os.WriteFile(p, []byte(out), 0o644)
}

func openFile(p string) {
	_ = windows.ShellExecute(0, windows.StringToUTF16Ptr("open"), windows.StringToUTF16Ptr(p), nil, nil, windows.SW_SHOWNORMAL)
}

// copyToClipboard — через PowerShell: путь может содержать кириллицу (clip.exe её портит).
func copyToClipboard(text string) {
	cmd := exec.Command(powershellPath(Config{}), "-NoProfile", "-Command", "Set-Clipboard -Value $env:SIL_CLIP")
	cmd.Env = append(os.Environ(), "SIL_CLIP="+text)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
	_ = cmd.Run()
}

// runUninstall — «Удалить» в «Приложениях» Windows: после подтверждения запускает
// SaveItLocal-Remove.cmd (тот же скрипт, что лежит в папке программы и в dist/).
// Скрипт останавливает помощник и запущенные им программы, чистит реестр, временные
// файлы и папку, а итог показывает в окне сообщения. «uninstall /quiet» — без вопросов.
func runUninstall() int {
	consoleUTF8()
	setupLang = systemLang()
	quiet := false
	for _, a := range os.Args[2:] {
		if strings.EqualFold(strings.TrimLeft(a, "/-"), "quiet") {
			quiet = true
		}
	}
	const yes = 6 // IDYES
	if !quiet && messageBox(L(setupLang, "uninstallConfirm"), windows.MB_YESNO|windows.MB_ICONQUESTION) != yes {
		return 0
	}
	script, err := payload.ReadFile("payload/" + removeScript)
	if err != nil {
		messageBox(err.Error(), windows.MB_OK|windows.MB_ICONERROR)
		return 1
	}
	// копия во временной папке: из папки программы скрипт удалит и себя
	tmp := filepath.Join(os.TempDir(), fmt.Sprintf("saveitlocal-remove-%d.cmd", os.Getpid()))
	if err := os.WriteFile(tmp, script, 0o644); err != nil {
		messageBox(err.Error(), windows.MB_OK|windows.MB_ICONERROR)
		return 1
	}
	args := "/quiet /gui"
	if quiet {
		args = "/quiet"
	}
	cmd := exec.Command(filepath.Join(os.Getenv("SystemRoot"), `System32\cmd.exe`))
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CmdLine:       `cmd.exe /c ""` + tmp + `" ` + args + `"`,
		HideWindow:    true,
		CreationFlags: createNoWindow | windows.DETACHED_PROCESS,
	}
	cmd.Env = append(os.Environ(), "SIL_LANG="+normLang(setupLang)) // язык итогового сообщения
	if err := cmd.Start(); err != nil {
		messageBox(err.Error(), windows.MB_OK|windows.MB_ICONERROR)
		return 1
	}
	return 0 // этот процесс скрипт остановит сам, если он ещё не завершился
}
