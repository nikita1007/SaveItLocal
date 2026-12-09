package main

// Хост Native Messaging: браузер запускает этот же .exe и общается с ним через
// stdin/stdout — 4 байта длины (little-endian) и JSON.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const hostVersion = "2.1.0" // 2.1: пауза (pause) и удаление недокачанного после паузы (discard)

// hostFeatures — что умеет помощник сверх базового протокола (расширение смотрит сюда, а не на
// номер версии): live — запись эфира через yt-dlp и команда stop; music — звук с тегами,
// обложкой и именем «Исполнитель - Трек», по желанию в MP3.
var hostFeatures = []string{"pause", "live", "music"}

const maxMessage = 64 << 20

// Config — пути к программам; пишет установщик в config.json рядом с .exe.
type Config struct {
	YtDlp      string `json:"ytdlp"`
	JSRuntime  string `json:"jsRuntime"` // для --js-runtimes, например deno:C:\...\deno.exe
	FFmpeg     string `json:"ffmpeg"`    // папка с ffmpeg.exe/ffprobe.exe
	OutDir     string `json:"outDir"`    // «Загрузки» пользователя
	LogDir     string `json:"logDir"`
	AutoUpdate bool   `json:"autoUpdate"` // раз в сутки yt-dlp -U
	Explorer   string `json:"explorer,omitempty"`
	PowerShell string `json:"powershell,omitempty"`
}

func configPath() string {
	if p := os.Getenv("SAVEITLOCAL_HOST_CONFIG"); p != "" {
		return p
	}
	exe, _ := os.Executable()
	return filepath.Join(filepath.Dir(exe), "config.json")
}

func loadConfig() (Config, error) {
	var cfg Config
	data, err := os.ReadFile(configPath())
	if err != nil {
		return cfg, err
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return cfg, err
	}
	if cfg.LogDir == "" {
		cfg.LogDir = filepath.Dir(configPath())
	}
	return cfg, nil
}

// ---------------------------------------------------------------- протокол

func readMessage(r io.Reader) ([]byte, error) {
	var n uint32
	if err := binary.Read(r, binary.LittleEndian, &n); err != nil {
		return nil, err
	}
	if n > maxMessage {
		return nil, fmt.Errorf("message too large")
	}
	buf := make([]byte, n)
	if _, err := io.ReadFull(r, buf); err != nil {
		return nil, err
	}
	return buf, nil
}

type Host struct {
	lang   string // язык последнего запроса (только для ошибок вне запросов)
	cfg    Config
	out    io.Writer
	outMu  sync.Mutex
	dlMu   sync.Mutex
	dl     *Download
	worker sync.WaitGroup
}

func (h *Host) send(msg map[string]any) {
	data, _ := json.Marshal(msg)
	h.outMu.Lock()
	defer h.outMu.Unlock()
	_ = binary.Write(h.out, binary.LittleEndian, uint32(len(data)))
	_, _ = h.out.Write(data)
	if f, ok := h.out.(interface{ Sync() error }); ok {
		_ = f.Sync()
	}
}

func errMsg(text string) map[string]any { return map[string]any{"type": "error", "message": text} }

func runHost(in io.Reader, out io.Writer) int {
	h := &Host{out: out}
	cfg, err := loadConfig()
	if err != nil {
		h.send(errMsg(L("", "notConfigured", err)))
		return 1
	}
	h.cfg = cfg
	r := bufio.NewReader(in)
	for {
		data, err := readMessage(r)
		if err != nil {
			if !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
				h.send(errMsg(L(h.lang, "badMessage", err.Error())))
			}
			break // браузер закрыл соединение (отмена, закрытие браузера)
		}
		var req Request
		if err := json.Unmarshal(data, &req); err != nil {
			h.send(errMsg(L(h.lang, "badMessage", err.Error())))
			break
		}
		if req.Lang != "" {
			h.lang = req.Lang // следующие ошибки протокола — на том же языке
		}
		h.handle(req)
	}
	// соединение закрыто: останавливаем yt-dlp, если он ещё работает
	h.dlMu.Lock()
	if h.dl != nil {
		h.dl.Cancel()
	}
	h.dlMu.Unlock()
	h.worker.Wait()
	return 0
}

func (h *Host) handle(req Request) {
	switch req.Cmd {
	case "ping":
		h.send(map[string]any{"type": "pong", "version": hostVersion, "features": hostFeatures, "ytdlp": ytdlpVersion(h.cfg), "platform": platformName})
	case "download":
		h.dlMu.Lock()
		defer h.dlMu.Unlock()
		if h.dl != nil && !h.dl.Finished() {
			h.send(errMsg(L(req.Lang, "alreadyRunning")))
			return
		}
		d := &Download{host: h, req: req}
		h.dl = d
		h.worker.Add(1)
		go func() {
			defer h.worker.Done()
			defer func() {
				if r := recover(); r != nil {
					h.send(errMsg(L(req.Lang, "helperPanic", r)))
				}
			}()
			d.Run()
		}()
	case "formats":
		h.send(h.listFormats(req))
	case "cancel":
		h.dlMu.Lock()
		if h.dl != nil {
			h.dl.Cancel()
		}
		h.dlMu.Unlock()
	case "pause":
		// остановить yt-dlp, но оставить недокачанные файлы: следующий запуск с тем же
		// запросом докачает их (yt-dlp продолжает .part и фрагменты по .ytdl)
		h.dlMu.Lock()
		if h.dl != nil {
			h.dl.Pause()
		}
		h.dlMu.Unlock()
	case "stop":
		// закончить запись эфира: yt-dlp завершается, записанное собирается в MP4
		h.dlMu.Lock()
		if h.dl != nil {
			h.dl.Stop()
		}
		h.dlMu.Unlock()
	case "discard":
		h.send(discardPartials(h.cfg, req))
	case "reveal":
		ok, problem := reveal(h.cfg, req.Lang, req.Path)
		h.send(map[string]any{"type": "revealed", "ok": ok, "message": problem})
	case "pickFolder":
		h.send(pickFolder(h.cfg, req.Lang, req.Initial, req.Subfolder))
	default:
		h.send(errMsg(L(req.Lang, "unknownCommand", req.Cmd)))
	}
}

// ---------------------------------------------------------------- куда сохранять

// resolveOutDir — выбранная пользователем папка или «Загрузки» + подпапка из настроек.
func resolveOutDir(cfg Config, req Request) (string, string) {
	if req.OutDir != "" {
		if !isAbsUserDir(req.OutDir) {
			return "", L(req.Lang, "badOutDir")
		}
		if st, err := os.Stat(req.OutDir); err != nil || !st.IsDir() {
			return "", L(req.Lang, "outDirMissing", req.OutDir)
		}
		return req.OutDir, ""
	}
	dir := cfg.OutDir
	if sub := safeSubfolder(req.Subfolder); sub != "" {
		dir = filepath.Join(dir, sub)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", L(req.Lang, "outDirCreate", err.Error())
	}
	return dir, ""
}

// ---------------------------------------------------------------- загрузка

type Download struct {
	host      *Host
	req       Request
	mu        sync.Mutex
	cmd       *exec.Cmd
	cancelled bool
	paused    bool // остановлена паузой: недокачанное не удаляем
	stopped   bool // запись эфира закончена пользователем: записанное сохраняем
	finished  bool
}

func (d *Download) Finished() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.finished
}

func (d *Download) Cancel() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.cancelled = true
	if d.cmd != nil && d.cmd.Process != nil && !d.finished {
		killTree(d.cmd) // вместе с ffmpeg, который запускает yt-dlp
	}
}

// Pause — остановить yt-dlp, сохранив недокачанные файлы.
func (d *Download) Pause() {
	d.mu.Lock()
	d.paused = true
	d.mu.Unlock()
	d.Cancel()
}

// Stop — закончить запись эфира (для обычной загрузки ничего не делает).
func (d *Download) Stop() {
	if !d.req.Live {
		return
	}
	d.mu.Lock()
	d.stopped = true
	d.mu.Unlock()
	d.Cancel()
}

func (d *Download) isStopped() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.stopped
}

func (d *Download) isPaused() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.paused
}

func (d *Download) isCancelled() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.cancelled
}

// Run — загрузка целиком; итог отправляется после пометки «завершено», чтобы следующий
// запрос сразу после ответа не получил «Загрузка уже идёт».
func (d *Download) Run() {
	msg := d.run()
	d.mu.Lock()
	d.finished = true
	d.mu.Unlock()
	if msg != nil {
		d.host.send(msg)
	}
}

// run возвращает итоговое сообщение (nil — загрузку отменили).
func (d *Download) run() map[string]any {
	h := d.host
	lang := d.req.Lang
	u, ok := downloadURL(d.req.URL)
	if !ok {
		return errMsg(L(lang, "badURL"))
	}
	outDir, problem := resolveOutDir(h.cfg, d.req)
	if problem != "" {
		return errMsg(problem)
	}
	maybeUpdateYtDlp(h.cfg)
	var partials []string // файлы, которые yt-dlp начал писать (их убираем после отмены)
	defer func() {
		if d.isCancelled() && !d.isPaused() && !d.isStopped() {
			removePartials(outDir, videoIDOf(d.req.URL))
			removeFiles(partials)
		}
	}()

	cookieFile, err := writeCookieFile(d.req.Cookies, u.Hostname())
	if err != nil {
		return errMsg(L(lang, "cookieWrite", err.Error()))
	}
	defer os.Remove(cookieFile)

	log := openLog(h.cfg, "last-run.log")
	if log != nil {
		defer log.Close()
	}
	// Путь к готовому файлу yt-dlp пишет и в отдельный файл (всегда UTF-8): в консоль
	// Windows он печатает в кодировке системы (cp1251), и русское название искажается.
	pathFile, err := os.CreateTemp("", "saveitlocal-path-*.txt")
	if err != nil {
		return errMsg(err.Error())
	}
	pathFile.Close()
	defer os.Remove(pathFile.Name())
	started := time.Now()

	pr, pw, err := os.Pipe()
	if err != nil {
		return errMsg(err.Error())
	}
	cmd := exec.Command(h.cfg.YtDlp, downloadArgs(h.cfg, d.req, cookieFile, outDir, pathFile.Name())...)
	cmd.Stdout, cmd.Stderr = pw, pw
	cmd.Env = childEnv()
	prepareChild(cmd)
	d.mu.Lock()
	if d.cancelled {
		d.mu.Unlock()
		pr.Close()
		pw.Close()
		if d.isPaused() {
			return pausedMsg(nil)
		}
		return nil
	}
	err = cmd.Start()
	d.cmd = cmd
	d.mu.Unlock()
	pw.Close()
	if err != nil {
		pr.Close()
		return errMsg(L(lang, "ytdlpStart", err.Error()))
	}

	var errs, hints []string
	path := ""
	var destMu sync.Mutex
	dest := "" // файл, который yt-dlp пишет сейчас
	stopWatch, watchDone := make(chan struct{}), make(chan struct{})
	if d.req.Live {
		go d.watchLive(watchDone, func() string {
			destMu.Lock()
			defer destMu.Unlock()
			return dest
		}, stopWatch)
	}
	last := time.Time{}
	sc := bufio.NewScanner(pr)
	sc.Buffer(make([]byte, 64<<10), 4<<20)
	for sc.Scan() {
		line := strings.TrimRight(sc.Text(), "\r")
		if p, ok := parseProgress(line); ok {
			if p.Phase == "mux" || time.Since(last) > 250*time.Millisecond {
				last = time.Now()
				h.send(map[string]any{"type": "progress", "phase": p.Phase, "bytes": p.Bytes, "total": p.Total, "speed": p.Speed})
			}
			continue
		}
		if log != nil {
			fmt.Fprintln(log, line)
		}
		switch {
		case strings.HasPrefix(line, "SILF "):
			path = line[5:]
		case strings.HasPrefix(line, "[download] Destination: "):
			p := strings.TrimPrefix(line, "[download] Destination: ")
			partials = append(partials, p)
			destMu.Lock()
			dest = p
			destMu.Unlock()
		case strings.HasPrefix(line, "ERROR:"):
			errs = append(errs, strings.TrimSpace(line[6:]))
		case strings.HasPrefix(line, "WARNING:") && hintWarning.MatchString(line):
			hints = append(hints, strings.TrimSpace(line[8:]))
		}
	}
	pr.Close()
	close(stopWatch) // прогресс записи больше не нужен: дальше сборка файла или итог
	if d.req.Live {
		<-watchDone // последнее сообщение о записи уходит раньше итога
	}
	waitErr := cmd.Wait()
	if d.isStopped() {
		return d.finishLive(dest, log)
	}
	if d.isPaused() {
		return pausedMsg(partials)
	}
	if d.isCancelled() {
		return nil
	}
	code := exitCode(waitErr)
	if code == 0 {
		if found := resultPath(pathFile.Name(), path, outDir, videoIDOf(d.req.URL), started); found != "" {
			if st, err := os.Stat(found); err == nil {
				return map[string]any{"type": "done", "path": found, "winPath": found, "size": st.Size()}
			}
		}
		errs = append(errs, L(lang, "fileMissing", outDir))
	}
	msg := errorMessage(lang, errs, hints, code)
	if log != nil {
		msg += L(lang, "details", log.Name())
	}
	return errMsg(msg)
}

func exitCode(err error) int {
	if err == nil {
		return 0
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return ee.ExitCode()
	}
	return -1
}

// ---------------------------------------------------------------- список форматов

const formatsTimeout = 3 * time.Minute

func (h *Host) listFormats(req Request) map[string]any {
	u, ok := downloadURL(req.URL)
	if !ok {
		return errMsg(L(req.Lang, "badURL"))
	}
	maybeUpdateYtDlp(h.cfg)
	cookieFile, err := writeCookieFile(req.Cookies, u.Hostname())
	if err != nil {
		return errMsg(L(req.Lang, "cookieWrite", err.Error()))
	}
	defer os.Remove(cookieFile)
	ctx, cancel := context.WithTimeout(context.Background(), formatsTimeout)
	defer cancel()
	args := append([]string{"-v"}, baseArgs(h.cfg, cookieFile, req)...)
	args = append(args, "-J", "--skip-download", "--", req.URL)
	cmd := exec.CommandContext(ctx, h.cfg.YtDlp, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	cmd.Env = childEnv()
	prepareChild(cmd)
	runErr := cmd.Run()
	if log := openLog(h.cfg, "last-formats.log"); log != nil {
		log.Write(stderr.Bytes())
		log.Close()
	}
	if ctx.Err() != nil {
		return errMsg(L(req.Lang, "formatsTimeout"))
	}
	if runErr != nil {
		var errs, hints []string
		for _, line := range strings.Split(stderr.String(), "\n") {
			line = strings.TrimRight(line, "\r")
			if strings.HasPrefix(line, "ERROR:") {
				errs = append(errs, strings.TrimSpace(line[6:]))
			} else if strings.HasPrefix(line, "WARNING:") && hintWarning.MatchString(line) {
				hints = append(hints, strings.TrimSpace(line[8:]))
			}
		}
		return errMsg(errorMessage(req.Lang, errs, hints, exitCode(runErr)))
	}
	info, err := parseInfo(stdout.Bytes())
	if err != nil {
		return errMsg(L(req.Lang, "formatsBad"))
	}
	id, _ := info["id"].(string)
	title, _ := info["title"].(string)
	return map[string]any{"type": "formats", "id": id, "title": title, "duration": info["duration"], "formats": compactFormats(info)}
}

// ---------------------------------------------------------------- журнал и прочее

// openLog — журнал последнего запуска (без cookie: yt-dlp -v их не печатает).
func openLog(cfg Config, name string) *os.File {
	if cfg.LogDir == "" {
		return nil
	}
	f, err := os.OpenFile(filepath.Join(cfg.LogDir, name), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return nil
	}
	fmt.Fprintf(f, "# SaveItLocal helper %s, %s\n", hostVersion, time.Now().Format("2006-01-02 15:04:05"))
	return f
}

// childEnv — yt-dlp (Python) должен писать в трубу в UTF-8, иначе русские названия ломаются.
func childEnv() []string {
	return append(os.Environ(), "PYTHONIOENCODING=utf-8", "PYTHONUTF8=1")
}

var versionLine = regexp.MustCompile(`\S+`)

func ytdlpVersion(cfg Config) string {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, cfg.YtDlp, "--version")
	prepareChild(cmd)
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	return versionLine.FindString(lines[len(lines)-1])
}

// maybeUpdateYtDlp — YouTube меняется быстро: раз в сутки yt-dlp обновляет сам себя.
func maybeUpdateYtDlp(cfg Config) {
	if !cfg.AutoUpdate || cfg.YtDlp == "" {
		return
	}
	stamp := filepath.Join(filepath.Dir(cfg.YtDlp), ".yt-dlp-updated")
	if st, err := os.Stat(stamp); err == nil && time.Since(st.ModTime()) < 24*time.Hour {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, cfg.YtDlp, "-U")
	prepareChild(cmd)
	if err := cmd.Run(); err == nil {
		_ = os.WriteFile(stamp, []byte(time.Now().Format(time.RFC3339)), 0o644)
	}
}

// resultPath — где готовый файл: из --print-to-file (UTF-8), из строки SILF или, если
// оба не подошли, самый свежий файл ролика «… [id].ext» в папке загрузки.
func resultPath(pathFile, printed, outDir, videoID string, since time.Time) string {
	if data, err := os.ReadFile(pathFile); err == nil {
		lines := strings.Split(strings.TrimSpace(strings.TrimPrefix(string(data), "\ufeff")), "\n")
		if p := strings.TrimSpace(lines[len(lines)-1]); p != "" {
			if _, err := os.Stat(p); err == nil {
				return p
			}
		}
	}
	if printed != "" {
		if _, err := os.Stat(printed); err == nil {
			return printed
		}
	}
	return newestDownload(outDir, videoID, since)
}

func newestDownload(outDir, videoID string, since time.Time) string {
	if videoID == "" {
		return ""
	}
	tag := "[" + videoID + "]"
	entries, err := os.ReadDir(outDir)
	if err != nil {
		return ""
	}
	best, bestTime := "", time.Time{}
	for _, e := range entries {
		name := e.Name()
		i := strings.Index(name, tag)
		if e.IsDir() || i < 0 {
			continue
		}
		rest := name[i+len(tag):]
		if strings.HasSuffix(name, ".part") || strings.HasSuffix(name, ".ytdl") || partialFrag.MatchString(rest) ||
			strings.Contains(rest, ".temp.") {
			continue
		}
		info, err := e.Info()
		// с запасом: на FAT/сетевых дисках время изменения грубее секунды
		if err != nil || info.ModTime().Before(since.Add(-2*time.Second)) {
			continue
		}
		if info.ModTime().After(bestTime) {
			best, bestTime = filepath.Join(outDir, name), info.ModTime()
		}
	}
	return best
}
