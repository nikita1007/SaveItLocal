#!/usr/bin/env bash
# Устанавливает хост Native Messaging для SaveItLocal: браузер в Windows → wsl.exe → yt-dlp в WSL.
#
#   ./tools/wsl-host/install.sh                 установить (или обновить хост и yt-dlp)
#   ./tools/wsl-host/install.sh --dry-run       только показать, что будет сделано
#   ./tools/wsl-host/install.sh --system-ytdlp  взять уже установленный yt-dlp, а не свой
#
# По умолчанию хост получает собственный свежий yt-dlp в ~/.local/share/saveitlocal/venv:
# YouTube меняется быстро, а последние версии yt-dlp требуют Python ≥ 3.11.
# Пути можно переопределить переменными: YTDLP, NODE, FFMPEG, OUT_DIR (папка загрузок в WSL-виде).
set -euo pipefail

DRY=0
SYSTEM_YTDLP=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY=1 ;;
    --system-ytdlp) SYSTEM_YTDLP=1 ;;
    *) echo "Неизвестный параметр: $arg" >&2; exit 2 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# манифест расширения: рядом с исходниками (extension/) или в папке из dist/ (SaveItLocal)
MANIFEST="${MANIFEST:-}"
if [[ -z "$MANIFEST" ]]; then
  for m in "$HERE/../../extension/manifest.json" "$HERE/../SaveItLocal/manifest.json"; do
    [[ -f "$m" ]] && grep -q '"key"' "$m" && MANIFEST="$m"
  done
fi
HOST_NAME="com.saveitlocal.ytdlp"
HOST_PY=/usr/bin/python3
DEST="$HOME/.local/share/saveitlocal"

die() { echo "Ошибка: $*" >&2; exit 1; }
run() { if (( DRY )); then echo "  [dry-run] $*"; else "$@"; fi; }
win() { (cd /mnt/c && cmd.exe /c "$1" 2>/dev/null | tr -d '\r'); }

for tool in wslpath cmd.exe reg.exe wsl.exe; do
  command -v "$tool" >/dev/null || die "не найден $tool: установщик рассчитан на WSL"
done
[[ -x "$HOST_PY" ]] || die "нужен системный python3 ($HOST_PY)"
[[ -n "${WSL_DISTRO_NAME:-}" ]] || die "не задан WSL_DISTRO_NAME, запустите установщик внутри WSL"
[[ -f "$MANIFEST" ]] || die "не найден manifest.json расширения (укажите путь: MANIFEST=... $0)"

# ID расширения считается из ключа в manifest.json (так же, как это делает браузер)
EXT_ID="$("$HOST_PY" - "$MANIFEST" <<'EOF'
import base64, hashlib, json, sys
key = json.load(open(sys.argv[1], encoding='utf-8'))['key']
digest = hashlib.sha256(base64.b64decode(key)).hexdigest()[:32]
print(''.join(chr(ord('a') + int(c, 16)) for c in digest))
EOF
)"

# Абсолютные пути: wsl.exe запускает хост без ~/.bashrc, поэтому pyenv/nvm в PATH не будет
VENV="$DEST/venv"
OWN_VENV=0
if [[ -z "${YTDLP:-}" ]]; then
  if (( SYSTEM_YTDLP )); then
    YTDLP="$(pyenv which yt-dlp 2>/dev/null || true)"
    [[ -n "$YTDLP" ]] || YTDLP="$(command -v yt-dlp || true)"
  else
    "$HOST_PY" -c 'import sys; sys.exit(sys.version_info < (3, 11))' \
      || die "для свежего yt-dlp нужен Python ≥ 3.11 ($HOST_PY), иначе запустите с --system-ytdlp"
    "$HOST_PY" -c 'import venv, ensurepip' 2>/dev/null \
      || die "нет модуля venv: sudo apt install python3-venv, иначе запустите с --system-ytdlp"
    YTDLP="$VENV/bin/yt-dlp"
    OWN_VENV=1
  fi
fi
(( OWN_VENV )) || [[ -n "$YTDLP" && -x "$YTDLP" ]] || die "yt-dlp не найден (pip install -U \"yt-dlp[default]\")"
NODE="${NODE:-$(command -v node || true)}"
[[ -n "$NODE" ]] && NODE="$(readlink -f "$NODE")"
FFMPEG="${FFMPEG:-$(command -v ffmpeg || true)}"

WIN_PROFILE="$(win 'echo %USERPROFILE%')"
WIN_LOCAL="$(win 'echo %LOCALAPPDATA%')"
[[ -n "$WIN_PROFILE" && -n "$WIN_LOCAL" ]] || die "не удалось узнать папки пользователя Windows"
OUT_DIR="${OUT_DIR:-$(wslpath "$WIN_PROFILE\\Downloads")}"
WIN_DIR_W="$WIN_LOCAL\\SaveItLocal"
WIN_DIR="$(wslpath "$WIN_DIR_W")"
BAT_W="$WIN_DIR_W\\saveitlocal_host.bat"
JSON_W="$WIN_DIR_W\\$HOST_NAME.json"

echo "SaveItLocal: хост yt-dlp"
echo "  ID расширения:  $EXT_ID"
echo "  yt-dlp:         $YTDLP$( (( OWN_VENV )) && echo ' (свой, будет установлен/обновлён)')"
echo "  node:           ${NODE:-нет (yt-dlp без JS-движка не справится с YouTube)}"
echo "  ffmpeg:         ${FFMPEG:-нет (видео и звук не будут сведены в один файл)}"
echo "  сохранять в:    $OUT_DIR"
echo "  хост в WSL:     $DEST"
echo "  файлы Windows:  $WIN_DIR_W"
[[ -n "$NODE" ]] || echo "Внимание: без node yt-dlp не сможет решать JS-задачи YouTube." >&2

CONFIG="$("$HOST_PY" - "$YTDLP" "$NODE" "$FFMPEG" "$OUT_DIR" <<'EOF'
import json, sys
ytdlp, node, ffmpeg, out_dir = sys.argv[1:]
print(json.dumps({'ytdlp': ytdlp, 'node': node, 'ffmpeg': ffmpeg, 'outDir': out_dir},
                 ensure_ascii=False, indent=2))
EOF
)"
HOST_JSON="$("$HOST_PY" - "$HOST_NAME" "$BAT_W" "$EXT_ID" <<'EOF'
import json, sys
name, path, ext_id = sys.argv[1:]
print(json.dumps({
    'name': name,
    'description': 'SaveItLocal: загрузка YouTube через yt-dlp',
    'path': path,
    'type': 'stdio',
    'allowed_origins': [f'chrome-extension://{ext_id}/'],
}, ensure_ascii=False, indent=2))
EOF
)"
BAT="@echo off"$'\r\n'"wsl.exe -d $WSL_DISTRO_NAME --exec $HOST_PY $DEST/saveitlocal_host.py"$'\r\n'

run mkdir -p "$DEST" "$WIN_DIR"
if (( OWN_VENV )); then
  [[ -x "$VENV/bin/python" ]] || run "$HOST_PY" -m venv "$VENV"
  run "$VENV/bin/pip" install --quiet --upgrade pip "yt-dlp[default]"
fi
run install -m 755 "$HERE/saveitlocal_host.py" "$DEST/saveitlocal_host.py"
if (( DRY )); then
  echo "  [dry-run] $DEST/config.json:"; echo "$CONFIG" | sed 's/^/    /'
  echo "  [dry-run] $WIN_DIR/saveitlocal_host.bat:"; printf '%s' "$BAT" | tr -d '\r' | sed 's/^/    /'
  echo "  [dry-run] $WIN_DIR/$HOST_NAME.json:"; echo "$HOST_JSON" | sed 's/^/    /'
else
  printf '%s\n' "$CONFIG" > "$DEST/config.json"
  printf '%s' "$BAT" > "$WIN_DIR/saveitlocal_host.bat"
  printf '%s\n' "$HOST_JSON" > "$WIN_DIR/$HOST_NAME.json"
fi

# Браузер ищет хост по ключу в реестре текущего пользователя (без прав администратора)
for base in 'Software\Google\Chrome' 'Software\BraveSoftware\Brave-Browser' 'Software\Microsoft\Edge'; do
  run reg.exe add "HKCU\\$base\\NativeMessagingHosts\\$HOST_NAME" /ve /t REG_SZ /d "$JSON_W" /f >/dev/null
done

if (( DRY )); then
  echo "Проверка завершена, ничего не изменено."
else
  echo "  установлен yt-dlp $("$YTDLP" --version 2>/dev/null | tail -1)"
  echo "Готово. Перезагрузите расширение на странице brave://extensions (или chrome://extensions)."
  echo "Обновить yt-dlp позже: запустите install.sh ещё раз."
fi
