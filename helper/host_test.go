package main

// go test ./...  (в Linux/WSL; Windows-части — Проводник, диалог, реестр — проверяются вручную)

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestFormatSelector(t *testing.T) {
	cases := []struct {
		req  Request
		want string
	}{
		{Request{Format: &FormatReq{ID: "299", Height: 1080, Fps: 60, Vcodec: "h264"}},
			"299+ba/bv*[height=1080][fps>30][vcodec~='^avc']+ba/b[height=1080][fps>30][vcodec~='^avc']" +
				"/bv*[height=1080]+ba/bv*[height<=1080]+ba/b"},
		{Request{Format: &FormatReq{ID: "18", Muxed: true, Height: 360}},
			"18/bv*[height=360]+ba/b[height=360]/bv*[height=360]+ba/bv*[height<=360]+ba/b"},
		{Request{}, ""},
		{Request{AudioOnly: true}, defaultAudio},
		{Request{AudioOnly: true, Format: &FormatReq{ID: "251", Acodec: "opus", Lang: "en"}},
			"251/ba[acodec~='^opus'][language=en]/ba[acodec~='^opus']/ba/b"},
		// мусор вместо id/кодека/языка отбрасывается
		{Request{Format: &FormatReq{ID: "137]+ba/b[x='", Height: -5, Vcodec: "x'];rm"}}, ""},
		{Request{AudioOnly: true, Format: &FormatReq{Acodec: "aac", Lang: "en']"}}, "ba[acodec~='^mp4a']/ba/b"},
	}
	for i, c := range cases {
		if got := formatSelector(c.req); got != c.want {
			t.Errorf("%d: got %q\nwant %q", i, got, c.want)
		}
	}
}

func TestCookiesToNetscape(t *testing.T) {
	out := cookiesToNetscape([]Cookie{
		{Domain: ".youtube.com", Name: "SAPISID", Value: "abc/def", Path: "/", Secure: true, ExpirationDate: 1900000000.5},
		{Domain: "www.youtube.com", Name: "PREF", Value: "f6=40", Path: "/", HTTPOnly: true, HostOnly: true},
		{Domain: ".google.com", Name: "SID", Value: "secret", Path: "/"},
		{Domain: ".youtube.com", Name: "BAD", Value: "a\tb", Path: "/"},
	}, "www.youtube.com")
	for _, want := range []string{
		".youtube.com\tTRUE\t/\tTRUE\t1900000000\tSAPISID\tabc/def",
		"#HttpOnly_www.youtube.com\tFALSE\t/\tFALSE\t0\tPREF\tf6=40",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("нет строки %q в\n%s", want, out)
		}
	}
	if strings.Contains(out, "google.com") || strings.Contains(out, "BAD") {
		t.Errorf("лишние cookie:\n%s", out)
	}
}

func TestParseProgress(t *testing.T) {
	p, ok := parseProgress("SILP downloading 1024 867082 NA 1381166.45")
	if !ok || p.Phase != "download" || p.Bytes != 1024 || p.Total != 867082 || p.Speed != 1381166 {
		t.Fatalf("%+v", p)
	}
	p, _ = parseProgress("SILP finished 3000 NA 3100 NA")
	if p.Phase != "mux" || p.Total != 3100 {
		t.Fatalf("%+v", p)
	}
	if _, ok := parseProgress("[download] 5%"); ok {
		t.Fatal("не строка прогресса")
	}
}

func TestParseChecksum(t *testing.T) {
	ytdlp := "622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c  yt-dlp.exe\n" +
		"1111111111111111111111111111111111111111111111111111111111111111  yt-dlp\n"
	if got := parseChecksum(ytdlp, "yt-dlp.exe"); got != "622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c" {
		t.Error(got)
	}
	deno := "Algorithm : SHA256\r\nHash      : CBA84B26E0DF5AE7F74FC66B86A95B866872A86292EBD84FA1E959927EDD93BF\r\n" +
		"Path      : C:\\a\\deno\\target\\release\\deno-x86_64-pc-windows-msvc.zip\r\n"
	if got := parseChecksum(deno, "deno-x86_64-pc-windows-msvc.zip"); got != "cba84b26e0df5ae7f74fc66b86a95b866872a86292ebd84fa1e959927edd93bf" {
		t.Error(got)
	}
	if got := parseChecksum(ytdlp, "missing.zip"); got != "" {
		t.Error("для чужого файла сумма не должна найтись:", got)
	}
}

func TestExtensionID(t *testing.T) {
	data, err := os.ReadFile("../extension/manifest.json")
	if err != nil {
		t.Skip(err)
	}
	var m struct{ Key string }
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatal(err)
	}
	id, err := extensionID(m.Key)
	if err != nil || id != "akalagidmogccpnnkhiiahcgpphhcnli" {
		t.Fatalf("%q %v", id, err)
	}
}

func makeZip(t *testing.T, files map[string]string) []byte {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range files {
		w, _ := zw.Create(name)
		w.Write([]byte(body))
	}
	zw.Close()
	return buf.Bytes()
}

func TestInstallDepVerifiesAndExtracts(t *testing.T) {
	archive := makeZip(t, map[string]string{
		"ffmpeg-x/bin/ffmpeg.exe":     "FFMPEG",
		"ffmpeg-x/bin/ffprobe.exe":    "FFPROBE",
		"ffmpeg-x/bin/avcodec.dll":    "DLL",
		"ffmpeg-x/doc/readme.txt":     "doc",
		"ffmpeg-x/bin/../../evil.exe": "evil",
	})
	sum := sha256.Sum256(archive)
	good := hex.EncodeToString(sum[:]) + "  ffmpeg.zip\n"
	sums := good
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ffmpeg.zip":
			w.Write(archive)
		case "/sums":
			io.WriteString(w, sums)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	ffmpeg := deps[1]
	d := Dep{Name: "ffmpeg", URL: srv.URL + "/ffmpeg.zip", SumsURL: srv.URL + "/sums", Target: "ffmpeg.exe", Extract: ffmpeg.Extract}

	setupLang = "ru"
	defer func() { setupLang = "" }()
	bin := t.TempDir()
	if err := installDep(d, bin, nil); err != nil {
		t.Fatal(err)
	}
	var names []string
	entries, _ := os.ReadDir(bin)
	for _, e := range entries {
		names = append(names, e.Name())
	}
	if strings.Join(names, ",") != "avcodec.dll,ffmpeg.exe,ffprobe.exe" {
		t.Fatalf("распаковано: %v", names)
	}

	// подменённый архив (сумма не совпадает) не устанавливается
	sums = strings.Repeat("0", 64) + "  ffmpeg.zip\n"
	bin2 := t.TempDir()
	if err := installDep(d, bin2, nil); err == nil || !strings.Contains(err.Error(), "контрольная сумма") {
		t.Fatalf("ожидалась ошибка контрольной суммы: %v", err)
	}
	if entries, _ := os.ReadDir(bin2); len(entries) != 0 {
		t.Fatalf("после ошибки в папке остались файлы: %v", entries)
	}
}

// ---------------------------------------------------------------- протокол хоста

const fakeYtDlp = "../tools/wsl-host/tests/fake_ytdlp.py"

type hostConn struct {
	t   *testing.T
	in  *io.PipeWriter
	out *io.PipeReader
	ret chan int
}

func startHost(t *testing.T, cfg Config, env map[string]string) *hostConn {
	t.Helper()
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.json")
	data, _ := json.Marshal(cfg)
	os.WriteFile(cfgPath, data, 0o644)
	t.Setenv("SAVEITLOCAL_HOST_CONFIG", cfgPath)
	for k, v := range env {
		t.Setenv(k, v)
	}
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	c := &hostConn{t: t, in: inW, out: outR, ret: make(chan int, 1)}
	go func() {
		c.ret <- runHost(inR, outW)
		outW.Close()
	}()
	return c
}

func (c *hostConn) send(msg any) {
	data, _ := json.Marshal(msg)
	binary.Write(c.in, binary.LittleEndian, uint32(len(data)))
	c.in.Write(data)
}

func (c *hostConn) recv() map[string]any {
	var n uint32
	if err := binary.Read(c.out, binary.LittleEndian, &n); err != nil {
		return nil
	}
	buf := make([]byte, n)
	io.ReadFull(c.out, buf)
	var m map[string]any
	json.Unmarshal(buf, &m)
	return m
}

func (c *hostConn) until(kind string) (map[string]any, []map[string]any) {
	var seen []map[string]any
	for {
		m := c.recv()
		if m == nil {
			c.t.Fatalf("хост закрылся, не прислав %s: %v", kind, seen)
		}
		seen = append(seen, m)
		if m["type"] == kind {
			return m, seen
		}
	}
}

func (c *hostConn) close() int {
	c.in.Close()
	go io.Copy(io.Discard, c.out)
	select {
	case r := <-c.ret:
		return r
	case <-time.After(15 * time.Second):
		c.t.Fatal("хост не завершился после закрытия соединения")
		return -1
	}
}

func testCfg(t *testing.T) (Config, string, string) {
	if _, err := os.Stat(fakeYtDlp); err != nil {
		t.Skip("нет поддельного yt-dlp:", err)
	}
	abs, _ := filepath.Abs(fakeYtDlp)
	tmp := t.TempDir()
	out := filepath.Join(tmp, "Downloads")
	return Config{YtDlp: abs, JSRuntime: "deno:/bin/deno-test", FFmpeg: "/usr/bin", OutDir: out, LogDir: tmp}, tmp, out
}

type fakeLog struct {
	Args       []string `json:"args"`
	Cookies    string   `json:"cookies"`
	CookieFile string   `json:"cookieFile"`
	OutDir     string   `json:"outDir"`
}

func readFakeLog(t *testing.T, path string) fakeLog {
	var l fakeLog
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	json.Unmarshal(data, &l)
	return l
}

var testCookies = []Cookie{
	{Domain: ".youtube.com", Name: "SAPISID", Value: "abc/def", Path: "/", Secure: true},
	{Domain: ".google.com", Name: "SID", Value: "secret", Path: "/"},
}

func TestHostDownload(t *testing.T) {
	cfg, tmp, out := testCfg(t)
	logPath := filepath.Join(tmp, "fake.json")
	c := startHost(t, cfg, map[string]string{"FAKE_YTDLP_LOG": logPath})
	c.send(map[string]any{"cmd": "download", "url": "https://www.youtube.com/watch?v=abc123", "cookies": testCookies,
		"maxHeight": 720, "concurrency": 6, "subfolder": "../SaveItLocal",
		"format": map[string]any{"id": "137", "height": 1080, "fps": 30, "vcodec": "h264"}})
	done, seen := c.until("done")
	if c.close() != 0 {
		t.Fatal("код возврата")
	}
	if filepath.Dir(done["path"].(string)) != filepath.Join(out, "_SaveItLocal") || done["size"].(float64) != 3000 {
		t.Fatalf("%v", done)
	}
	phases := []string{}
	for _, m := range seen {
		if m["type"] == "progress" {
			phases = append(phases, m["phase"].(string))
		}
	}
	if len(phases) == 0 || phases[len(phases)-1] != "mux" {
		t.Fatalf("фазы: %v", phases)
	}
	l := readFakeLog(t, logPath)
	args := strings.Join(l.Args, " ")
	for _, want := range []string{"-f 137+ba/", "--js-runtimes deno:/bin/deno-test", "-N 6", "-- https://www.youtube.com/watch?v=abc123"} {
		if !strings.Contains(args, want) {
			t.Errorf("нет %q в %s", want, args)
		}
	}
	if strings.Contains(args, "res:720") {
		t.Error("лимит автовыбора не должен мешать явному выбору")
	}
	if !strings.Contains(l.Cookies, "SAPISID\tabc/def") || strings.Contains(l.Cookies, "google.com") {
		t.Errorf("cookie: %s", l.Cookies)
	}
	if _, err := os.Stat(l.CookieFile); !os.IsNotExist(err) {
		t.Error("файл cookie не удалён")
	}
}

func TestHostErrorsAndCancel(t *testing.T) {
	cfg, tmp, out := testCfg(t)
	logPath := filepath.Join(tmp, "fake.json")

	c := startHost(t, cfg, map[string]string{"FAKE_YTDLP_LOG": logPath, "FAKE_YTDLP_MODE": "error"})
	c.send(map[string]any{"cmd": "download", "url": "https://www.youtube.com/watch?v=abc123", "cookies": testCookies, "lang": "ru"})
	m, _ := c.until("error")
	c.close()
	msg := m["message"].(string)
	if !strings.Contains(msg, "Sign in to confirm") || !strings.Contains(msg, "n challenge solving failed") ||
		!strings.Contains(msg, "last-run.log") {
		t.Fatalf("сообщение: %s", msg)
	}
	if data, _ := os.ReadFile(filepath.Join(tmp, "last-run.log")); strings.Contains(string(data), "abc/def") {
		t.Fatal("значение cookie попало в журнал")
	}

	c = startHost(t, cfg, map[string]string{"FAKE_YTDLP_LOG": logPath})
	c.send(map[string]any{"cmd": "download", "url": "file:///C:/Windows/win.ini", "cookies": testCookies, "lang": "ru"})
	m, _ = c.until("error")
	c.send(map[string]any{"cmd": "download", "url": "https://www.youtube.com/watch?v=abc123", "outDir": "/нет/такой/папки", "lang": "ru"})
	m2, _ := c.until("error")
	// тот же отказ по-английски — язык берётся из запроса
	c.send(map[string]any{"cmd": "download", "url": "javascript:alert(1)", "lang": "en-US"})
	m3, _ := c.until("error")
	c.close()
	if m3["message"] != "Only http and https links can be downloaded with yt-dlp" {
		t.Fatalf("английский ответ: %v", m3)
	}
	if !strings.Contains(m["message"].(string), "только ссылки http и https") || !strings.Contains(m2["message"].(string), "не найдена") {
		t.Fatalf("%v / %v", m, m2)
	}

	// отмена: yt-dlp остановлен, недокачанный кусок этого ролика убран, чужие и готовые файлы целы
	os.MkdirAll(out, 0o755)
	keep := []string{filepath.Join(out, "Ролик [abc123].mp4"), filepath.Join(out, "Другой [zzz999].f1.mp4.part")}
	for _, p := range keep {
		os.WriteFile(p, nil, 0o644)
	}
	os.Remove(logPath)
	c = startHost(t, cfg, map[string]string{"FAKE_YTDLP_LOG": logPath, "FAKE_YTDLP_MODE": "slow"})
	c.send(map[string]any{"cmd": "download", "url": "https://www.youtube.com/watch?v=abc123", "cookies": testCookies})
	c.until("progress")
	start := time.Now()
	c.send(map[string]any{"cmd": "cancel"})
	if c.close() != 0 || time.Since(start) > 5*time.Second {
		t.Fatal("отмена не остановила yt-dlp")
	}
	if _, err := os.Stat(filepath.Join(out, "Ролик [abc123].f137.mp4.part")); !os.IsNotExist(err) {
		t.Error("недокачанный кусок не удалён")
	}
	for _, p := range keep {
		if _, err := os.Stat(p); err != nil {
			t.Error("удалён чужой/готовый файл", p)
		}
	}
	if _, err := os.Stat(readFakeLog(t, logPath).CookieFile); !os.IsNotExist(err) {
		t.Error("файл cookie не удалён после отмены")
	}
}

func TestHostFormatsPingAndPicker(t *testing.T) {
	cfg, tmp, _ := testCfg(t)
	logPath := filepath.Join(tmp, "fake.json")
	c := startHost(t, cfg, map[string]string{"FAKE_YTDLP_LOG": logPath})
	c.send(map[string]any{"cmd": "ping"})
	pong, _ := c.until("pong")
	c.send(map[string]any{"cmd": "formats", "url": "https://www.youtube.com/watch?v=abc123", "cookies": testCookies})
	m, _ := c.until("formats")
	c.close()
	if pong["ytdlp"] != "2099.01.01" {
		t.Errorf("pong: %v", pong)
	}
	data, _ := json.Marshal(m)
	if strings.Contains(string(data), "SECRET") {
		t.Fatal("подписанные ссылки ушли в расширение")
	}
	var ids []string
	for _, f := range m["formats"].([]any) {
		ids = append(ids, f.(map[string]any)["id"].(string))
	}
	if strings.Join(ids, ",") != "140,137,18" {
		t.Fatalf("форматы: %v", ids)
	}

	// «Проводник» и «диалог выбора папки» — подделки, пишущие аргументы в файл
	winLog := filepath.Join(tmp, "win.json")
	fake, _ := filepath.Abs("../tools/wsl-host/tests/fake_win.py")
	cfg.Explorer, cfg.PowerShell = fake, fake
	video := filepath.Join(tmp, "Ролик с пробелами [abc123].mp4")
	os.WriteFile(video, nil, 0o644)
	c = startHost(t, cfg, map[string]string{"FAKE_WIN_LOG": winLog, "FAKE_WIN_OUT": tmp})
	c.send(map[string]any{"cmd": "reveal", "path": video})
	r, _ := c.until("revealed")
	var wl struct{ Args []string }
	wdata, _ := os.ReadFile(winLog)
	json.Unmarshal(wdata, &wl)
	c.send(map[string]any{"cmd": "reveal", "path": "/nowhere/x.mp4"})
	r2, _ := c.until("revealed")
	c.send(map[string]any{"cmd": "pickFolder"})
	p, _ := c.until("picked")
	c.close()
	if r["ok"] != true || len(wl.Args) != 2 || wl.Args[0] != "/select," || wl.Args[1] != video {
		t.Fatalf("reveal: %v %v", r, wl.Args)
	}
	if r2["ok"] != false {
		t.Fatalf("несуществующий файл: %v", r2)
	}
	if p["path"] != tmp {
		t.Fatalf("pickFolder: %v", p)
	}
}

func TestHostNotConfigured(t *testing.T) {
	t.Setenv("SAVEITLOCAL_HOST_CONFIG", filepath.Join(t.TempDir(), "nope.json"))
	var out bytes.Buffer
	if runHost(strings.NewReader(""), &out) != 1 {
		t.Fatal("код возврата")
	}
	if !strings.Contains(out.String(), "SaveItLocal-Setup.exe") {
		t.Fatal(out.String())
	}
}

// Настоящие релизы с GitHub (~150 МБ): SAVEITLOCAL_NET_TEST=1 go test -run TestRealDeps
// Только скачивание, проверка SHA-256 и распаковка — программы не запускаются.
func TestRealDeps(t *testing.T) {
	if os.Getenv("SAVEITLOCAL_NET_TEST") == "" {
		t.Skip("сетевой тест: SAVEITLOCAL_NET_TEST=1")
	}
	bin := t.TempDir()
	for _, d := range deps {
		if err := installDep(d, bin, nil); err != nil {
			t.Fatalf("%s: %v", d.Name, err)
		}
		st, err := os.Stat(filepath.Join(bin, d.Target))
		if err != nil || st.Size() < 100<<10 {
			t.Fatalf("%s: нет %s", d.Name, d.Target)
		}
		t.Logf("%s: %s %.1f МБ", d.Name, d.Target, float64(st.Size())/(1<<20))
	}
	entries, _ := os.ReadDir(bin)
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	t.Logf("bin: %v", names)
}

// Русское название: в Windows yt-dlp печатает путь в cp1251, и по строке SILF файл не
// найти — путь берётся из --print-to-file, а без него — поиском «[id]» в папке.
func TestHostDownloadResultPath(t *testing.T) {
	for _, mode := range []string{"cp1251", "noprint"} {
		t.Run(mode, func(t *testing.T) {
			cfg, tmp, out := testCfg(t)
			c := startHost(t, cfg, map[string]string{"FAKE_YTDLP_LOG": filepath.Join(tmp, "fake.json"), "FAKE_YTDLP_MODE": mode})
			c.send(map[string]any{"cmd": "download", "url": "https://www.youtube.com/watch?v=abc123", "cookies": testCookies})
			m, seen := c.until("done")
			c.close()
			if m["path"] != filepath.Join(out, "Ролик [abc123].mp4") {
				t.Fatalf("путь: %v (%v)", m["path"], seen)
			}
			args := strings.Join(readFakeLog(t, filepath.Join(tmp, "fake.json")).Args, " ")
			if !strings.Contains(args, "--encoding utf-8") || !strings.Contains(args, "--print-to-file after_move:%(filepath)s") {
				t.Fatalf("аргументы: %s", args)
			}
		})
	}
}

func TestNewestDownloadSkipsPartsAndOldFiles(t *testing.T) {
	dir := t.TempDir()
	write := func(name string, age time.Duration) string {
		p := filepath.Join(dir, name)
		os.WriteFile(p, []byte("x"), 0o644)
		os.Chtimes(p, time.Now().Add(-age), time.Now().Add(-age))
		return p
	}
	start := time.Now().Add(-time.Minute)
	write("Старый [abc123].mp4", time.Hour) // скачан раньше — не он
	write("Ролик [abc123].f137.mp4", 0)     // дорожка до сводки
	write("Ролик [abc123].mp4.part", 0)
	write("Чужой [zzz999].mp4", 0)
	want := write("Ролик [abc123].mkv", 0)
	if got := newestDownload(dir, "abc123", start); got != want {
		t.Fatalf("got %q want %q", got, want)
	}
	if got := newestDownload(dir, "nope42", start); got != "" {
		t.Fatalf("для другого ролика: %q", got)
	}
}

// Словари помощника: одинаковые ключи и подстановки во всех языках, без длинных тире.
func TestMessages(t *testing.T) {
	verbs := regexp.MustCompile(`%[-+# 0-9.]*[a-zA-Z%]`)
	en := messages["en"]
	for code, dict := range messages {
		if len(dict) != len(en) {
			t.Errorf("%s: %d ключей, в en %d", code, len(dict), len(en))
		}
		for key, s := range dict {
			base, ok := en[key]
			if !ok {
				t.Errorf("%s.%s нет в en", code, key)
				continue
			}
			if a, b := strings.Join(verbs.FindAllString(s, -1), ","), strings.Join(verbs.FindAllString(base, -1), ","); a != b {
				t.Errorf("%s.%s: подстановки %q, в en %q", code, key, a, b)
			}
			if strings.ContainsAny(s, "—–") {
				t.Errorf("%s.%s: длинное тире: %s", code, key, s)
			}
		}
	}
	if L("ru-RU", "alreadyRunning") != "Загрузка уже идёт" || L("de", "alreadyRunning") != "A download is already running" {
		t.Error("выбор языка")
	}
	guide, err := os.ReadFile("payload/guide.html")
	if err != nil {
		t.Fatal(err)
	}
	if strings.ContainsAny(string(guide), "—–") {
		t.Error("в инструкции есть длинное тире")
	}
}

// Любой сайт: cookie только этого сайта, Referer страницы, название для прямой ссылки на поток.
func TestHostAnySite(t *testing.T) {
	cfg, tmp, out := testCfg(t)
	logPath := filepath.Join(tmp, "fake.json")
	c := startHost(t, cfg, map[string]string{"FAKE_YTDLP_LOG": logPath})
	cookies := []Cookie{
		{Domain: ".rutube.ru", Name: "session", Value: "r1", Path: "/"},
		{Domain: "rutube.ru", Name: "pref", Value: "r2", Path: "/", HostOnly: true},
		{Domain: ".youtube.com", Name: "SAPISID", Value: "y1", Path: "/"},
		{Domain: "evil-rutube.ru", Name: "x", Value: "e1", Path: "/"},
	}
	c.send(map[string]any{"cmd": "download", "url": "https://rutube.ru/video/443aaa3bbcac9de9a6d15f1ceae50153/",
		"referer": "https://rutube.ru/video/443aaa3bbcac9de9a6d15f1ceae50153/", "cookies": cookies})
	done, _ := c.until("done")
	l := readFakeLog(t, logPath)
	args := strings.Join(l.Args, " ")
	if !strings.Contains(args, "--referer https://rutube.ru/video/") || !strings.Contains(args, "-o %(title).150B [%(id)s].%(ext)s") {
		t.Fatalf("аргументы: %s", args)
	}
	if !strings.Contains(l.Cookies, "session\tr1") || strings.Contains(l.Cookies, "SAPISID") || strings.Contains(l.Cookies, "evil") {
		t.Fatalf("cookie другого сайта не должны уходить yt-dlp:\n%s", l.Cookies)
	}
	if !strings.HasPrefix(done["path"].(string), out) {
		t.Fatalf("%v", done)
	}

	// прямая ссылка на поток с CDN: название страницы и короткий хэш ссылки
	c.send(map[string]any{"cmd": "download", "url": "https://river-1.rutube.ru/hls/abc/master.m3u8",
		"title": "Мстители: Финал 100%", "format": map[string]any{"height": 1080}})
	c.until("done")
	c.close()
	args = strings.Join(readFakeLog(t, logPath).Args, " ")
	if !strings.Contains(args, "-o Мстители_ Финал 100%% [") || !strings.Contains(args, "bv*[height=1080]+ba") {
		t.Fatalf("аргументы: %s", args)
	}
	if strings.Contains(args, "--referer") {
		t.Fatal("Referer передаётся только если он есть")
	}
}

func TestSafeFileName(t *testing.T) {
	for in, want := range map[string]string{
		"Мстители: Финал / Endgame": "Мстители_ Финал _ Endgame",
		"  ..скрытый.  ":            "скрытый",
		"<>":                        "__",
		"":                          "video",
	} {
		if got := safeFileName(in, 150); got != want {
			t.Errorf("%q: %q, ожидалось %q", in, got, want)
		}
	}
}

// Пауза: yt-dlp остановлен, недокачанное осталось (его докачает следующий запуск), а ответ
// перечисляет начатые файлы. discard по этому списку убирает только незавершённое и только
// в папке загрузки.
func TestHostPauseAndDiscard(t *testing.T) {
	cfg, tmp, out := testCfg(t)
	logPath := filepath.Join(tmp, "fake.json")
	os.MkdirAll(out, 0o755)
	done := filepath.Join(out, "Готовый [abc123].mp4")
	other := filepath.Join(tmp, "elsewhere.f1.mp4")
	for _, p := range []string{done, other, other + ".part"} {
		os.WriteFile(p, nil, 0o644)
	}

	c := startHost(t, cfg, map[string]string{"FAKE_YTDLP_LOG": logPath, "FAKE_YTDLP_MODE": "slow"})
	req := map[string]any{"cmd": "download", "url": "https://www.youtube.com/watch?v=abc123", "cookies": testCookies}
	c.send(req)
	c.until("progress")
	start := time.Now()
	c.send(map[string]any{"cmd": "pause"})
	m, _ := c.until("paused")
	if c.close() != 0 || time.Since(start) > 5*time.Second {
		t.Fatal("пауза не остановила yt-dlp")
	}
	part := filepath.Join(out, "Ролик [abc123].f137.mp4")
	if _, err := os.Stat(part + ".part"); err != nil {
		t.Fatal("пауза удалила недокачанный файл")
	}
	list, _ := m["partials"].([]any)
	if len(list) != 1 || list[0] != part {
		t.Fatalf("partials: %v", m)
	}
	if _, err := os.Stat(readFakeLog(t, logPath).CookieFile); !os.IsNotExist(err) {
		t.Error("файл cookie не удалён после паузы")
	}

	// пути, которые нельзя трогать: готовый файл и файлы вне папки загрузки
	c = startHost(t, cfg, nil)
	c.send(map[string]any{"cmd": "discard", "url": req["url"], "paths": []string{part, done, other, "relative.f1.mp4"}})
	r, _ := c.until("discarded")
	c.close()
	if _, err := os.Stat(part + ".part"); !os.IsNotExist(err) {
		t.Error("недокачанный файл не удалён")
	}
	for _, p := range []string{done, other, other + ".part"} {
		if _, err := os.Stat(p); err != nil {
			t.Error("удалён файл, который трогать нельзя:", p)
		}
	}
	if r["removed"].(float64) < 1 {
		t.Errorf("%v", r)
	}
}

// fakeFFmpeg — поддельный ffmpeg в отдельной папке: копирует вход в выход и пишет аргументы
// в ffmpeg.json; с FAKE_FFMPEG_FAIL=1 завершается с ошибкой.
func fakeFFmpeg(t *testing.T) string {
	dir := t.TempDir()
	script := `#!/usr/bin/env python3
import json, os, shutil, sys
args = sys.argv[1:]
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'ffmpeg.json'), 'w') as f:
    json.dump(args, f)
if os.environ.get('FAKE_FFMPEG_FAIL'):
    print('Invalid data found when processing input', file=sys.stderr)
    sys.exit(1)
shutil.copyfile(args[args.index('-i') + 1], args[-1])
`
	if err := os.WriteFile(filepath.Join(dir, "ffmpeg"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return dir
}

// Эфир: yt-dlp пишет MPEG-TS в .part, хост раз в секунду сообщает размер и длительность,
// а по stop завершает yt-dlp и собирает записанное в MP4 (или оставляет .ts, если ffmpeg
// не справился).
func TestHostLiveStop(t *testing.T) {
	for _, fail := range []bool{false, true} {
		t.Run(fmt.Sprintf("ffmpegFails=%v", fail), func(t *testing.T) {
			cfg, tmp, out := testCfg(t)
			cfg.FFmpeg = fakeFFmpeg(t)
			env := map[string]string{"FAKE_YTDLP_LOG": filepath.Join(tmp, "fake.json"), "FAKE_YTDLP_MODE": "live", "FAKE_FFMPEG_FAIL": ""}
			if fail {
				env["FAKE_FFMPEG_FAIL"] = "1"
			}
			c := startHost(t, cfg, env)
			c.send(map[string]any{"cmd": "download", "url": "https://www.youtube.com/watch?v=abc123", "cookies": testCookies,
				"live": true, "format": map[string]any{"height": 720}, "lang": "ru"})
			for {
				m, _ := c.until("progress")
				if m["phase"] == "live" && m["bytes"].(float64) > 0 {
					break
				}
			}
			c.send(map[string]any{"cmd": "stop"})
			m, seen := c.until("done")
			if c.close() != 0 {
				t.Fatal("хост завершился с ошибкой")
			}
			want := filepath.Join(out, "Эфир [abc123].mp4")
			if fail {
				want = filepath.Join(out, "Эфир [abc123].ts")
			}
			if m["path"] != want {
				t.Fatalf("path = %v, want %s (%v)", m["path"], want, seen)
			}
			st, err := os.Stat(want)
			if err != nil || st.Size() == 0 || int64(m["size"].(float64)) != st.Size() {
				t.Fatalf("файл записи: %v %v", err, m)
			}
			if _, err := os.Stat(filepath.Join(out, "Эфир [abc123].mp4.part")); !os.IsNotExist(err) {
				t.Error(".part остался после сборки")
			}
			if fail {
				if _, err := os.Stat(filepath.Join(out, "Эфир [abc123].mp4")); !os.IsNotExist(err) {
					t.Error("после ошибки ffmpeg остался недособранный MP4")
				}
			}
			args := strings.Join(readFakeLog(t, filepath.Join(tmp, "fake.json")).Args, " ")
			if !strings.Contains(args, "-f b[height<=720]/b --hls-use-mpegts") {
				t.Errorf("аргументы yt-dlp: %s", args)
			}
			ff, _ := os.ReadFile(filepath.Join(cfg.FFmpeg, "ffmpeg.json"))
			if !strings.Contains(string(ff), `"-c", "copy"`) {
				t.Errorf("ffmpeg должен пересобирать без перекодирования: %s", ff)
			}
		})
	}
}

// stop без записи эфира ничего не делает, а pong сообщает, что помощник умеет записывать эфир.
func TestHostLiveFeatureAndStopIgnored(t *testing.T) {
	cfg, tmp, _ := testCfg(t)
	c := startHost(t, cfg, map[string]string{"FAKE_YTDLP_LOG": filepath.Join(tmp, "fake.json")})
	c.send(map[string]any{"cmd": "ping"})
	m, _ := c.until("pong")
	if !strings.Contains(fmt.Sprint(m["features"]), "live") {
		t.Fatalf("pong: %v", m)
	}
	c.send(map[string]any{"cmd": "download", "url": "https://www.youtube.com/watch?v=abc123", "cookies": testCookies})
	c.until("progress")
	c.send(map[string]any{"cmd": "stop"})
	if m, _ := c.until("done"); !strings.HasSuffix(m["path"].(string), "Ролик [abc123].mp4") {
		t.Fatalf("обычная загрузка после stop: %v", m)
	}
	c.close()
}

// Звук: отдельный аудиофайл с тегами и обложкой; MP3 — только по выбору; трек с музыкального
// сайта называется «Исполнитель - Трек» без id.
func TestAudioArgs(t *testing.T) {
	join := func(r Request) string {
		return strings.Join(downloadArgs(Config{}, r, "c.txt", "/out", "p.txt"), " ")
	}
	a := join(Request{URL: "https://music.youtube.com/watch?v=abc123", AudioOnly: true})
	for _, want := range []string{"-x --embed-metadata --embed-thumbnail --convert-thumbnails jpg", "-o %(title).150B [%(id)s].%(ext)s"} {
		if !strings.Contains(a, want) {
			t.Errorf("нет %q в %s", want, a)
		}
	}
	if strings.Contains(a, "--audio-format") || strings.Contains(a, "Topic") {
		t.Errorf("без выбора MP3 звук не перекодируется: %s", a)
	}
	m := join(Request{URL: "https://music.youtube.com/watch?v=abc123", AudioOnly: true, Music: true, AudioFormat: "mp3"})
	for _, want := range []string{"--audio-format mp3 --audio-quality 0", "-o %(artist,creator,uploader)s - %(track,title).150B.%(ext)s",
		"--replace-in-metadata uploader,artist  - Topic$ "} {
		if !strings.Contains(m, want) {
			t.Errorf("нет %q в %s", want, m)
		}
	}
	v := join(Request{URL: "https://www.youtube.com/watch?v=abc123", Music: true})
	if strings.Contains(v, "-x") || strings.Contains(v, "embed-thumbnail") || strings.Contains(v, "%(artist") {
		t.Errorf("видео качается как раньше: %s", v)
	}
}
