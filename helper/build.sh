#!/usr/bin/env bash
# Собирает dist/SaveItLocal-Setup.exe — установщик и хост SaveItLocal для Windows в одном файле.
# Обычно вызывается из scripts/build.py; можно и отдельно: ./helper/build.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
OUT="$ROOT/dist/SaveItLocal-Setup.exe"
cd "$HERE"

# расширение встраивается в .exe (go:embed) — без тестов, как в ZIP
rm -rf payload/extension
mkdir -p payload/extension
cp -a "$ROOT/extension/." payload/extension/
rm -rf payload/extension/tests
find payload/extension -name '.*' -type f -delete

go vet ./...
GOOS=windows GOARCH=amd64 go vet ./...
go test ./...
mkdir -p "$ROOT/dist"
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o "$OUT.tmp" .
mv -f "$OUT.tmp" "$OUT"
echo "$OUT $(stat -c %s "$OUT")"
