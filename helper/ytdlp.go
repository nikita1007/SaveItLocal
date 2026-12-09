package main

// Работа с yt-dlp: cookie, селектор формата, аргументы, разбор вывода.
// Перенос проверенного хоста tools/wsl-host/saveitlocal_host.py (WSL) на Go.

import (
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// Cookie — так их отдаёт chrome.cookies.getAll.
type Cookie struct {
	Domain         string  `json:"domain"`
	Name           string  `json:"name"`
	Value          string  `json:"value"`
	Path           string  `json:"path"`
	Secure         bool    `json:"secure"`
	HTTPOnly       bool    `json:"httpOnly"`
	HostOnly       bool    `json:"hostOnly"`
	ExpirationDate float64 `json:"expirationDate"`
}

// FormatReq — выбор пользователя в попапе. Строку -f из него собирает хост.
type FormatReq struct {
	ID     string  `json:"id"`
	Height float64 `json:"height"`
	Fps    float64 `json:"fps"`
	Vcodec string  `json:"vcodec"`
	Acodec string  `json:"acodec"`
	Lang   string  `json:"lang"`
	Muxed  bool    `json:"muxed"`
}

// Request — сообщение от расширения.
type Request struct {
	Cmd         string     `json:"cmd"`
	URL         string     `json:"url"`
	Cookies     []Cookie   `json:"cookies"`
	AudioOnly   bool       `json:"audioOnly"`
	MaxHeight   float64    `json:"maxHeight"`
	PreferCodec string     `json:"preferCodec"`
	Subfolder   string     `json:"subfolder"`
	Concurrency float64    `json:"concurrency"`
	Format      *FormatReq `json:"format"`
	OutDir      string     `json:"outDir"`
	Path        string     `json:"path"`
	Initial     string     `json:"initial"`
	Lang        string     `json:"lang"`        // язык ответов: en, ru…
	Referer     string     `json:"referer"`     // страница, с которой открыто видео (многие CDN без неё отказывают)
	Title       string     `json:"title"`       // имя файла для прямых ссылок на поток (у них нет своего названия)
	Paths       []string   `json:"paths"`       // discard: файлы, которые yt-dlp писал до паузы
	Live        bool       `json:"live"`        // запись прямого эфира: до команды stop или конца эфира
	Music       bool       `json:"music"`       // трек с музыкального сайта: имя «Исполнитель - Трек»
	AudioFormat string     `json:"audioFormat"` // звук: "" — как есть (без перекодирования), "mp3"
}

var (
	cookieDomain   = regexp.MustCompile(`^\.?(?:[a-z0-9-]+\.)+[a-z0-9-]+$`)
	formatID       = regexp.MustCompile(`^[\w.-]{1,40}$`)
	langRe         = regexp.MustCompile(`^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$`)
	videoIDRe      = regexp.MustCompile(`(?:[?&]v=|youtu\.be/|/shorts/|/live/)([\w-]{6,20})`)
	hintWarning    = regexp.MustCompile(`(?i)challenge|SABR|PO Token|formats have been skipped|missing a URL|n function|sig function`)
	badCookieChars = regexp.MustCompile(`[\t\r\n]`)
)

var vcodecRe = map[string]string{"h264": "^avc", "h265": "^(hev|hvc)", "vp9": "^vp0?9", "av1": "^av01"}
var acodecRe = map[string]string{"aac": "^mp4a", "opus": "^opus"}

const defaultAudio = "ba[ext=m4a]/ba/b"

// downloadURL — адрес для yt-dlp: только http(s) с хостом (никаких file:, javascript: и т.п.).
func downloadURL(raw string) (*url.URL, bool) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || strings.ContainsAny(raw, " \t\r\n") {
		return nil, false
	}
	return u, true
}

// cookieForHost — cookie подходит адресу: её домен совпадает с хостом или является его родителем.
func cookieForHost(domain, host string) bool {
	d := strings.TrimPrefix(strings.ToLower(domain), ".")
	host = strings.ToLower(host)
	return d != "" && (host == d || strings.HasSuffix(host, "."+d))
}

// cookiesToNetscape — cookie браузера в формат cookies.txt; только те, что относятся к host:
// чужие cookie (других сайтов) yt-dlp не получает, даже если их прислали.
func cookiesToNetscape(cookies []Cookie, host string) string {
	var b strings.Builder
	b.WriteString("# Netscape HTTP Cookie File\n# Temporary file written by SaveItLocal\n\n")
	for _, c := range cookies {
		domain := strings.ToLower(c.Domain)
		path := c.Path
		if path == "" {
			path = "/"
		}
		if !cookieDomain.MatchString(domain) || c.Name == "" || !cookieForHost(domain, host) {
			continue
		}
		if badCookieChars.MatchString(domain + c.Name + c.Value + path) {
			continue
		}
		if !c.HostOnly && !strings.HasPrefix(domain, ".") {
			domain = "." + domain
		}
		prefix := ""
		if c.HTTPOnly {
			prefix = "#HttpOnly_"
		}
		b.WriteString(strings.Join([]string{
			prefix + domain, boolStr(!c.HostOnly), path, boolStr(c.Secure),
			strconv.FormatInt(int64(c.ExpirationDate), 10), c.Name, c.Value,
		}, "\t"))
		b.WriteByte('\n')
	}
	return b.String()
}

func boolStr(v bool) string {
	if v {
		return "TRUE"
	}
	return "FALSE"
}

// writeCookieFile — временный файл только для владельца; удалить сразу после yt-dlp.
func writeCookieFile(cookies []Cookie, host string) (string, error) {
	f, err := os.CreateTemp("", "saveitlocal-cookies-*.txt")
	if err != nil {
		return "", err
	}
	name := f.Name()
	_ = f.Chmod(0o600)
	if _, err := f.WriteString(cookiesToNetscape(cookies, host)); err != nil {
		f.Close()
		os.Remove(name)
		return "", err
	}
	if err := f.Close(); err != nil {
		os.Remove(name)
		return "", err
	}
	return name, nil
}

// formatSelector — строка для -f по выбору пользователя; "" — «лучшее» по настройкам.
func formatSelector(req Request) string {
	f := FormatReq{}
	if req.Format != nil {
		f = *req.Format
	}
	id := f.ID
	if !formatID.MatchString(id) {
		id = ""
	}
	if req.AudioOnly {
		var parts []string
		if id != "" {
			parts = append(parts, id)
		}
		if ac, ok := acodecRe[f.Acodec]; ok {
			if langRe.MatchString(f.Lang) {
				parts = append(parts, fmt.Sprintf("ba[acodec~='%s'][language=%s]", ac, f.Lang))
			}
			parts = append(parts, fmt.Sprintf("ba[acodec~='%s']", ac))
		}
		if len(parts) == 0 {
			return defaultAudio
		}
		return strings.Join(append(parts, "ba", "b"), "/")
	}
	height := positiveInt(f.Height)
	fps := positiveInt(f.Fps)
	if id == "" && height == 0 {
		return ""
	}
	var parts []string
	if id != "" {
		if f.Muxed {
			parts = append(parts, id)
		} else {
			parts = append(parts, id+"+ba")
		}
	}
	if height > 0 {
		cond := []string{fmt.Sprintf("height=%d", height)}
		if fps > 31 {
			cond = append(cond, "fps>30")
		} else if fps > 0 {
			cond = append(cond, "fps<=30")
		}
		if vc, ok := vcodecRe[f.Vcodec]; ok {
			cond = append(cond, fmt.Sprintf("vcodec~='%s'", vc))
		}
		exact := "[" + strings.Join(cond, "][") + "]"
		// точно выбранный вариант → то же разрешение в другом кодеке → ближайшее ниже
		parts = append(parts, "bv*"+exact+"+ba", "b"+exact,
			fmt.Sprintf("bv*[height=%d]+ba", height), fmt.Sprintf("bv*[height<=%d]+ba", height))
	}
	return strings.Join(append(parts, "b"), "/")
}

func positiveInt(v float64) int {
	if math.IsNaN(v) || v <= 0 || v > 100000 {
		return 0
	}
	return int(v)
}

// baseArgs — общее для загрузки и списка форматов: cookie, JS-движок, без чужих конфигов.
func baseArgs(cfg Config, cookieFile string, req Request) []string {
	// --encoding utf-8: иначе в Windows yt-dlp печатает в cp1251, и русские названия
	// в выводе и журнале искажаются
	args := []string{"--ignore-config", "--no-playlist", "--encoding", "utf-8", "--cookies", cookieFile}
	if cfg.JSRuntime != "" {
		args = append(args, "--js-runtimes", cfg.JSRuntime)
	}
	if _, ok := downloadURL(req.Referer); ok {
		args = append(args, "--referer", req.Referer)
	}
	return args
}

func downloadArgs(cfg Config, req Request, cookieFile, outDir, pathFile string) []string {
	args := append([]string{"-v"}, baseArgs(cfg, cookieFile, req)...)
	args = append(args,
		"--newline", "--progress", "--color", "never",
		"--no-simulate", "--print", "after_move:SILF %(filepath)s",
		"--print-to-file", "after_move:%(filepath)s", pathFile,
		"--progress-template",
		"download:SILP %(progress.status)s %(progress.downloaded_bytes)s "+
			"%(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s",
		"-P", outDir,
		"-o", outputTemplate(req),
		"-N", strconv.Itoa(clamp(positiveInt(req.Concurrency), 1, 16, 4)),
	)
	if cfg.FFmpeg != "" {
		args = append(args, "--ffmpeg-location", cfg.FFmpeg)
	}
	sel := formatSelector(req)
	if req.Live && !req.AudioOnly {
		// эфир: один готовый поток в MPEG-TS, чтобы запись можно было прервать в любой момент
		return append(args, "-f", liveSelector(req), "--hls-use-mpegts", "--", req.URL)
	}
	if req.AudioOnly {
		args = append(args, "-f", sel)
		args = append(args, audioArgs(req)...)
	} else {
		var sort []string
		if mh := positiveInt(req.MaxHeight); mh > 0 && sel == "" {
			sort = append(sort, fmt.Sprintf("res:%d", mh))
		}
		if req.PreferCodec == "" || req.PreferCodec == "compat" {
			sort = append(sort, "vcodec:h264", "acodec:m4a")
		}
		if sel == "" {
			sel = "bv*+ba/b"
		}
		args = append(args, "-f", sel, "--merge-output-format", "mp4/mkv")
		if len(sort) > 0 {
			args = append(args, "-S", strings.Join(sort, ","))
		}
	}
	return append(args, "--", req.URL)
}

func clamp(v, lo, hi, def int) int {
	if v == 0 {
		v = def
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// Progress — строка SILP из --progress-template.
type Progress struct {
	Phase string
	Bytes int64
	Total int64
	Speed int64
}

func parseProgress(line string) (Progress, bool) {
	if !strings.HasPrefix(line, "SILP ") {
		return Progress{}, false
	}
	p := strings.Fields(line)
	num := func(i int) int64 {
		if i >= len(p) {
			return 0
		}
		v, err := strconv.ParseFloat(p[i], 64)
		if err != nil || v < 0 {
			return 0
		}
		return int64(v)
	}
	total := num(3)
	if total == 0 {
		total = num(4)
	}
	phase := "download"
	if len(p) > 1 && p[1] == "finished" {
		phase = "mux" // после последней дорожки yt-dlp сводит их ffmpeg
	}
	return Progress{Phase: phase, Bytes: num(2), Total: total, Speed: num(5)}, true
}

// errorMessage — последняя ошибка yt-dlp и, если есть, подсказка из его предупреждений.
func errorMessage(lang string, errors, hints []string, code int) string {
	msg := L(lang, "exitCode", code)
	if len(errors) > 0 {
		msg = errors[len(errors)-1]
	}
	if len(hints) > 0 && !strings.Contains(msg, hints[0]) {
		msg += L(lang, "hint", hints[0])
	}
	return msg
}

// outputTemplate — имя файла: название и id от yt-dlp или, для прямой ссылки на поток,
// название страницы с коротким хэшем ссылки (чтобы разные ролики не перезаписывали друг друга).
func outputTemplate(req Request) string {
	title := strings.TrimSpace(req.Title)
	if title == "" && req.Music && req.AudioOnly {
		// трек: «Исполнитель - Название», без id ролика (у музыки он только мешает)
		return "%(artist,creator,uploader)s - %(track,title).150B.%(ext)s"
	}
	if title == "" {
		return "%(title).150B [%(id)s].%(ext)s"
	}
	sum := sha1.Sum([]byte(req.URL))
	name := safeFileName(title, 150) + " [" + hex.EncodeToString(sum[:4]) + "]"
	return strings.ReplaceAll(name, "%", "%%") + ".%(ext)s"
}

var badFileChars = regexp.MustCompile(`[\\/:*?"<>|\x00-\x1f]`)

// safeFileName — допустимое имя файла Windows (без запрещённых символов и точки в конце).
func safeFileName(s string, max int) string {
	s = strings.Join(strings.Fields(badFileChars.ReplaceAllString(s, "_")), " ")
	if r := []rune(s); len(r) > max {
		s = string(r[:max])
	}
	s = strings.TrimRight(strings.TrimLeft(s, ". "), ". ")
	if s == "" {
		return "video"
	}
	return s
}

func videoIDOf(url string) string {
	if m := videoIDRe.FindStringSubmatch(url); m != nil {
		return m[1]
	}
	return ""
}

var partialFrag = regexp.MustCompile(`^\.f[\w-]+\.`)

// removePartials — после отмены убирает недокачанные куски ролика (только с «[id]» этого ролика).
func removePartials(outDir, videoID string) {
	if outDir == "" || videoID == "" {
		return
	}
	tag := "[" + videoID + "]"
	entries, err := os.ReadDir(outDir)
	if err != nil {
		return
	}
	for _, e := range entries {
		name := e.Name()
		i := strings.Index(name, tag)
		if i < 0 {
			continue
		}
		rest := name[i+len(tag):]
		if strings.HasSuffix(name, ".part") || strings.HasSuffix(name, ".ytdl") ||
			partialFrag.MatchString(rest) || strings.Contains(rest, ".temp.") {
			os.Remove(filepath.Join(outDir, name))
		}
	}
}

func safeSubfolder(name string) string {
	s := regexp.MustCompile(`[\\/:*?"<>|\x00-\x1f]`).ReplaceAllString(name, "_")
	s = strings.Trim(strings.TrimSpace(s), ".")
	if r := []rune(s); len(r) > 60 {
		s = string(r[:60])
	}
	return s
}

// compactFormat — только то, что нужно попапу: без подписанных ссылок.
func compactFormat(f map[string]any) map[string]any {
	str := func(k string) string {
		if v, ok := f[k].(string); ok {
			return v
		}
		return ""
	}
	num := func(k string) float64 {
		if v, ok := f[k].(float64); ok && v > 0 {
			return v
		}
		return 0
	}
	orNone := func(s string) string {
		if s == "" {
			return "none"
		}
		return s
	}
	size := num("filesize")
	if size == 0 {
		size = num("filesize_approx")
	}
	drm, _ := f["has_drm"].(bool)
	return map[string]any{
		"id": str("format_id"), "ext": str("ext"), "width": num("width"), "height": num("height"),
		"fps": num("fps"), "vcodec": orNone(str("vcodec")), "acodec": orNone(str("acodec")),
		"size": size, "tbr": num("tbr"), "abr": num("abr"), "protocol": str("protocol"),
		"note": str("format_note"), "lang": str("language"), "drm": drm,
	}
}

func compactFormats(info map[string]any) []map[string]any {
	list, _ := info["formats"].([]any)
	out := []map[string]any{}
	for _, x := range list {
		f, ok := x.(map[string]any)
		if !ok {
			continue
		}
		c := compactFormat(f)
		// раскадровки (storyboard) — картинки, а не видео
		if c["id"] == "" || (c["vcodec"] == "none" && c["acodec"] == "none") || c["protocol"] == "mhtml" {
			continue
		}
		out = append(out, c)
	}
	return out
}

func parseInfo(data []byte) (map[string]any, error) {
	var info map[string]any
	if err := json.Unmarshal(data, &info); err != nil {
		return nil, err
	}
	return info, nil
}

// removeFiles — убрать недокачанные файлы после отмены: сам файл и его .part/.ytdl.
// Пути взяты из строк «[download] Destination:» вывода yt-dlp, то есть это файлы,
// которые он сам начал писать в этой загрузке.
// pausedMsg — ответ на паузу: какие файлы yt-dlp начал писать (их можно удалить командой
// discard, если загрузку отменят, не продолжив).
func pausedMsg(partials []string) map[string]any {
	if partials == nil {
		partials = []string{}
	}
	return map[string]any{"type": "paused", "partials": partials}
}

// discardPartials — отмена загрузки, стоящей на паузе: процесса yt-dlp уже нет, поэтому
// убираем недокачанное по списку из ответа на паузу. Удаляются только незавершённые файлы
// (.part, .ytdl, фрагменты, промежуточные дорожки .fNNN и .temp) и только в папке загрузки
// этого запроса — готовые и чужие файлы не трогаются, даже если их пути прислали.
func discardPartials(cfg Config, req Request) map[string]any {
	outDir, problem := resolveOutDir(cfg, req)
	if problem != "" {
		return errMsg(problem)
	}
	removed := 0
	rm := func(p string) {
		if os.Remove(p) == nil {
			removed++
		}
	}
	entries, _ := os.ReadDir(outDir)
	for _, raw := range req.Paths {
		p := filepath.Clean(raw)
		if !filepath.IsAbs(p) || !strings.EqualFold(filepath.Dir(p), filepath.Clean(outDir)) {
			continue
		}
		base := filepath.Base(p)
		rm(p + ".part")
		rm(p + ".ytdl")
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), base+".part-Frag") {
				rm(filepath.Join(outDir, e.Name()))
			}
		}
		if intermediateFile.MatchString(base) || strings.Contains(base, ".temp.") {
			rm(p)
		}
	}
	removePartials(outDir, videoIDOf(req.URL))
	return map[string]any{"type": "discarded", "removed": removed}
}

// промежуточная дорожка до склейки: «Название [id].f137.mp4»
var intermediateFile = regexp.MustCompile(`\.f[\w-]+\.[A-Za-z0-9]+$`)

func removeFiles(paths []string) {
	for _, p := range paths {
		for _, f := range []string{p, p + ".part", p + ".ytdl"} {
			os.Remove(f)
		}
	}
}

// audioArgs — загрузка звука: отдельный аудиофайл (-x) с тегами и обложкой. По умолчанию
// без перекодирования (M4A/Opus как на сайте); "mp3" — перекодирование в MP3 наилучшего качества.
func audioArgs(req Request) []string {
	args := []string{"-x"}
	if req.AudioFormat == "mp3" {
		args = append(args, "--audio-format", "mp3", "--audio-quality", "0")
	}
	args = append(args, "--embed-metadata", "--embed-thumbnail", "--convert-thumbnails", "jpg")
	if req.Music {
		// автоканалы YouTube Music называются «Исполнитель - Topic»
		args = append(args, "--replace-in-metadata", "uploader,artist", ` - Topic$`, "")
	}
	return args
}
