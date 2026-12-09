package main

// Скачивание yt-dlp, ffmpeg и deno с официальных релизов GitHub с проверкой SHA-256.

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Dep — компонент: файл (или архив) и файл контрольных сумм рядом с ним в релизе.
type Dep struct {
	Name    string
	URL     string
	SumsURL string
	// Extract — какие файлы взять из архива и под какими именами; nil — сам файл и есть программа.
	Extract func(name string) (string, bool)
	Target  string // имя программы в bin (для проверки «уже установлено»)
}

var deps = []Dep{
	{
		Name:    "yt-dlp",
		URL:     "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe",
		SumsURL: "https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS",
		Target:  "yt-dlp.exe",
	},
	{
		Name:    "ffmpeg",
		URL:     "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl-shared.zip",
		SumsURL: "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/checksums.sha256",
		Target:  "ffmpeg.exe",
		// из bin/ архива: ffmpeg.exe, ffprobe.exe и библиотеки .dll (сборка «shared» вдвое меньше)
		Extract: func(name string) (string, bool) {
			dir, file := path.Split(name)
			if !strings.HasSuffix(dir, "/bin/") {
				return "", false
			}
			if file == "ffmpeg.exe" || file == "ffprobe.exe" || strings.HasSuffix(strings.ToLower(file), ".dll") {
				return file, true
			}
			return "", false
		},
	},
	{
		Name:    "deno",
		URL:     "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip",
		SumsURL: "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip.sha256sum",
		Target:  "deno.exe",
		Extract: func(name string) (string, bool) { return name, name == "deno.exe" },
	},
}

// setupLang — язык сообщений установщика (ошибки загрузки компонентов).
var setupLang = ""

var sha256Hex = regexp.MustCompile(`(?i)\b[0-9a-f]{64}\b`)

// parseChecksum — SHA-256 для файла из «хэш  имя» (sha256sum) или из вывода
// Get-FileHash (Hash : …), где файл в списке один.
func parseChecksum(text, file string) string {
	lines := strings.Split(text, "\n")
	for _, l := range lines {
		f := strings.Fields(strings.TrimSpace(l))
		if len(f) >= 2 && strings.TrimPrefix(f[len(f)-1], "*") == file {
			if h := sha256Hex.FindString(l); h != "" {
				return strings.ToLower(h)
			}
		}
	}
	all := sha256Hex.FindAllString(text, -1)
	if len(all) == 1 {
		return strings.ToLower(all[0])
	}
	return ""
}

var httpClient = &http.Client{Timeout: 30 * time.Minute}

func fetchText(url string) (string, error) {
	resp, err := httpClient.Get(url)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return string(b), err
}

// fetchFile — скачивает во временный файл, показывая прогресс; возвращает путь и SHA-256.
func fetchFile(url, dir string, progress func(done, total int64)) (string, string, error) {
	resp, err := httpClient.Get(url)
	if err != nil {
		return "", "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", "", fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	f, err := os.CreateTemp(dir, "download-*.tmp")
	if err != nil {
		return "", "", err
	}
	h := sha256.New()
	var done int64
	buf := make([]byte, 256<<10)
	last := time.Time{}
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := f.Write(buf[:n]); werr != nil {
				f.Close()
				os.Remove(f.Name())
				return "", "", werr
			}
			h.Write(buf[:n])
			done += int64(n)
			if progress != nil && time.Since(last) > 300*time.Millisecond {
				last = time.Now()
				progress(done, resp.ContentLength)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			f.Close()
			os.Remove(f.Name())
			return "", "", rerr
		}
	}
	if progress != nil {
		progress(done, resp.ContentLength)
	}
	if err := f.Close(); err != nil {
		os.Remove(f.Name())
		return "", "", err
	}
	return f.Name(), hex.EncodeToString(h.Sum(nil)), nil
}

// installDep — скачать, сверить SHA-256 и разложить в binDir.
// Релиз «latest» у ffmpeg пересобирается ежедневно: если сумма не сошлась, пробуем ещё раз.
func installDep(d Dep, binDir string, progress func(done, total int64)) error {
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		sums, err := fetchText(d.SumsURL)
		if err != nil {
			lastErr = fmt.Errorf("%s: %w", L(setupLang, "checksums"), err)
			continue
		}
		want := parseChecksum(sums, path.Base(d.URL))
		if want == "" {
			return fmt.Errorf("%s", L(setupLang, "checksumMissing", path.Base(d.URL)))
		}
		tmp, got, err := fetchFile(d.URL, binDir, progress)
		if err != nil {
			lastErr = err
			continue
		}
		if got != want {
			os.Remove(tmp)
			lastErr = fmt.Errorf("%s", L(setupLang, "checksumMismatch", want[:12], got[:12]))
			continue
		}
		defer os.Remove(tmp)
		if d.Extract == nil {
			return replaceFile(tmp, filepath.Join(binDir, d.Target))
		}
		return extractZip(tmp, binDir, d.Extract)
	}
	return lastErr
}

func extractZip(zipPath, binDir string, pick func(string) (string, bool)) error {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return err
	}
	defer zr.Close()
	found := 0
	for _, f := range zr.File {
		name, ok := pick(f.Name)
		if !ok || strings.ContainsAny(name, `/\`) || name == "" {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		tmp, err := os.CreateTemp(binDir, "extract-*.tmp")
		if err != nil {
			rc.Close()
			return err
		}
		_, cerr := io.Copy(tmp, rc)
		rc.Close()
		if err := tmp.Close(); err != nil || cerr != nil {
			os.Remove(tmp.Name())
			if cerr != nil {
				return cerr
			}
			return err
		}
		if err := replaceFile(tmp.Name(), filepath.Join(binDir, name)); err != nil {
			return err
		}
		found++
	}
	if found == 0 {
		return fmt.Errorf("%s", L(setupLang, "archiveEmpty"))
	}
	return nil
}

// replaceFile — заменить файл, даже если старый сейчас запущен (Windows не даёт его
// перезаписать, но даёт переименовать).
func replaceFile(src, dst string) error {
	if err := os.Rename(src, dst); err == nil {
		return nil
	}
	old := dst + ".old"
	os.Remove(old)
	if err := os.Rename(dst, old); err != nil && !os.IsNotExist(err) {
		return err
	}
	if err := os.Rename(src, dst); err != nil {
		return err
	}
	os.Remove(old) // не получится, пока старый запущен — уберём при следующей установке
	return nil
}
