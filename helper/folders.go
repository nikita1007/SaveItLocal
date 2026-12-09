package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
)

// defaultOutDir — «Загрузки» + подпапка из настроек (если она уже есть).
func defaultOutDir(cfg Config, subfolder string) string {
	if sub := safeSubfolder(subfolder); sub != "" && cfg.OutDir != "" {
		p := filepath.Join(cfg.OutDir, sub)
		if st, err := os.Stat(p); err == nil && st.IsDir() {
			return p
		}
	}
	return cfg.OutDir
}

// pickedResult — ответ на pickFolder: пустой путь значит «Отмена».
func pickedResult(lang, path string) map[string]any {
	if path == "" {
		return map[string]any{"type": "picked", "path": ""}
	}
	if !isAbsUserDir(path) {
		return errMsg(L(lang, "pickerBadFolder", path))
	}
	return map[string]any{"type": "picked", "path": path}
}

// extensionID — ID расширения из ключа manifest.json (так же считает браузер):
// первые 16 байт SHA-256 открытого ключа, каждая шестнадцатеричная цифра → буква a–p.
func extensionID(key string) (string, error) {
	der, err := base64.StdEncoding.DecodeString(key)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(der)
	var b strings.Builder
	for _, c := range hex.EncodeToString(sum[:16]) {
		b.WriteByte(byte('a' + strings.IndexRune("0123456789abcdef", c)))
	}
	return b.String(), nil
}
