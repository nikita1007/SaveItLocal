#!/usr/bin/env bash
# Удаляет хост Native Messaging SaveItLocal: ключи реестра, файлы в Windows и в WSL.
set -euo pipefail

HOST_NAME="com.saveitlocal.ytdlp"
DEST="$HOME/.local/share/saveitlocal"

for base in 'Software\Google\Chrome' 'Software\BraveSoftware\Brave-Browser' 'Software\Microsoft\Edge'; do
  reg.exe delete "HKCU\\$base\\NativeMessagingHosts\\$HOST_NAME" /f >/dev/null 2>&1 || true
done

WIN_LOCAL="$(cd /mnt/c && cmd.exe /c 'echo %LOCALAPPDATA%' 2>/dev/null | tr -d '\r')"
if [[ -n "$WIN_LOCAL" ]]; then
  WIN_DIR="$(wslpath "$WIN_LOCAL\\SaveItLocal")"
  rm -f "$WIN_DIR/saveitlocal_host.bat" "$WIN_DIR/$HOST_NAME.json"
  rmdir "$WIN_DIR" 2>/dev/null || true
fi
rm -f "$DEST/saveitlocal_host.py" "$DEST/config.json" "$DEST/last-run.log"
rm -rf "$DEST/venv"
rmdir "$DEST" 2>/dev/null || true
echo "Хост SaveItLocal удалён."
