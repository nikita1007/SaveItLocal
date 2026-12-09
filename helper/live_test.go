package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Настоящий ffmpeg: оборванная на полуслове запись MPEG-TS (так её оставляет остановленный
// yt-dlp) собирается в MP4 с видео и звуком.
func TestRemuxTruncatedTS(t *testing.T) {
	ff, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("нет ffmpeg")
	}
	dir := t.TempDir()
	src := filepath.Join(dir, "Эфир [abc123].mp4.part")
	gen := exec.Command(ff, "-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25", "-f", "lavfi",
		"-i", "sine=frequency=440", "-t", "4", "-c:v", "libx264", "-c:a", "aac", "-f", "mpegts", src)
	if out, err := gen.CombinedOutput(); err != nil {
		t.Skipf("ffmpeg не собрал тестовый поток: %v %s", err, out)
	}
	data, _ := os.ReadFile(src)
	os.WriteFile(src, data[:len(data)-777], 0o644) // процесс завершили посреди пакета

	dst := filepath.Join(dir, "Эфир [abc123].mp4")
	if err := remux(Config{FFmpeg: filepath.Dir(ff)}, src, dst); err != nil {
		t.Fatal(err)
	}
	probe, err := exec.Command("ffprobe", "-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", dst).Output()
	if err != nil {
		t.Skip("нет ffprobe")
	}
	if got := strings.Fields(string(probe)); strings.Join(got, ",") != "video,audio" {
		t.Fatalf("потоки в MP4: %v", got)
	}
}
