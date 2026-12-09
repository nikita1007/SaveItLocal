package main

// Запись прямого эфира через yt-dlp. Эфир YouTube нельзя записать из браузера: в ссылках на
// сегменты есть «n-challenge», который решает только JS плеера, а yt-dlp умеет его решать.
//
// yt-dlp пишет эфир через ffmpeg в «Название [id].mp4.part» в формате MPEG-TS: такой файл
// остаётся целым, даже если процесс завершить в любой момент. По команде stop хост завершает
// yt-dlp и сам пересобирает записанное в MP4 (без перекодирования). Если эфир закончился
// сам, yt-dlp завершается и собирает файл сам — это обычный итог «done».

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const remuxTimeout = 30 * time.Minute

// liveSelector — формат для эфира: лучший готовый (видео со звуком) не выше выбранной высоты.
// Эфиры отдаются через HLS одним потоком; «bv*+ba» запустил бы два ffmpeg на один эфир.
func liveSelector(req Request) string {
	h := 0
	if req.Format != nil {
		h = positiveInt(req.Format.Height)
	}
	if h == 0 {
		h = positiveInt(req.MaxHeight)
	}
	if h > 0 {
		return fmt.Sprintf("b[height<=%d]/b", h)
	}
	return "b"
}

// ffmpegPath — ffmpeg из папки, которую записал установщик, иначе из PATH.
func ffmpegPath(cfg Config) string {
	name := "ffmpeg"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	if cfg.FFmpeg != "" {
		p := filepath.Join(cfg.FFmpeg, name)
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	return ""
}

// freeName — путь, которого ещё нет: «Эфир.mp4», «Эфир (1).mp4», …
func freeName(path string) string {
	if _, err := os.Stat(path); os.IsNotExist(err) {
		return path
	}
	ext := filepath.Ext(path)
	base := strings.TrimSuffix(path, ext)
	for i := 1; i < 1000; i++ {
		p := fmt.Sprintf("%s (%d)%s", base, i, ext)
		if _, err := os.Stat(p); os.IsNotExist(err) {
			return p
		}
	}
	return base + fmt.Sprintf(" (%d)", time.Now().Unix()) + ext
}

// remux — MPEG-TS в MP4 без перекодирования. Служебные потоки (ID3 и т.п.) в MP4 не
// поместятся, поэтому берём только видео и звук.
func remux(cfg Config, src, dst string) error {
	exe := ffmpegPath(cfg)
	if exe == "" {
		return fmt.Errorf("ffmpeg not found")
	}
	ctx, cancel := context.WithTimeout(context.Background(), remuxTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, "-nostdin", "-y", "-hide_banner", "-loglevel", "error",
		"-i", src, "-map", "0:v?", "-map", "0:a?", "-c", "copy", "-movflags", "+faststart", dst)
	cmd.Env = childEnv()
	prepareChild(cmd)
	out, err := cmd.CombinedOutput()
	if err != nil {
		os.Remove(dst)
		return fmt.Errorf("%v: %s", err, strings.TrimSpace(string(out)))
	}
	if st, err := os.Stat(dst); err != nil || st.Size() == 0 {
		os.Remove(dst)
		return fmt.Errorf("ffmpeg produced no file")
	}
	return nil
}

// recordingFile — файл, в который yt-dlp сейчас пишет эфир (.part или сам файл).
func recordingFile(dest string) string {
	if dest == "" {
		return ""
	}
	if _, err := os.Stat(dest + ".part"); err == nil {
		return dest + ".part"
	}
	if _, err := os.Stat(dest); err == nil {
		return dest
	}
	return ""
}

// finishLive — запись остановлена пользователем: собираем записанное в MP4. Если ffmpeg не
// справился, оставляем запись как есть, с расширением .ts (её открывает любой плеер).
func (d *Download) finishLive(dest string, log *os.File) map[string]any {
	lang := d.req.Lang
	src := recordingFile(dest)
	st, err := os.Stat(src)
	if src == "" || err != nil || st.Size() == 0 {
		if src != "" {
			os.Remove(src)
		}
		return errMsg(L(lang, "liveNothing"))
	}
	d.host.send(map[string]any{"type": "progress", "phase": "mux", "bytes": st.Size(), "total": st.Size()})
	base := strings.TrimSuffix(dest, filepath.Ext(dest))
	mp4 := freeName(base + ".mp4")
	if err := remux(d.host.cfg, src, mp4); err == nil {
		os.Remove(src)
		return doneMsg(mp4)
	} else if log != nil {
		fmt.Fprintln(log, "remux:", err)
	}
	ts := freeName(base + ".ts")
	if err := os.Rename(src, ts); err != nil {
		return errMsg(err.Error())
	}
	return doneMsg(ts)
}

func doneMsg(path string) map[string]any {
	var size int64
	if st, err := os.Stat(path); err == nil {
		size = st.Size()
	}
	return map[string]any{"type": "done", "path": path, "winPath": path, "size": size}
}

// watchLive — пока идёт запись, раз в секунду сообщает размер файла и длительность записи:
// ffmpeg внутри yt-dlp прогресса не печатает.
func (d *Download) watchLive(done chan<- struct{}, dest func() string, stop <-chan struct{}) {
	defer close(done)
	started := time.Now()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-stop:
			return
		case <-tick.C:
			var size int64
			if f := recordingFile(dest()); f != "" {
				if st, err := os.Stat(f); err == nil {
					size = st.Size()
				}
			}
			d.host.send(map[string]any{"type": "progress", "phase": "live", "bytes": size,
				"elapsed": int(time.Since(started).Seconds())})
		}
	}
}
