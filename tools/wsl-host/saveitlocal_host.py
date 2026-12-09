#!/usr/bin/env python3
"""SaveItLocal: хост Native Messaging, который скачивает ролики YouTube через yt-dlp.

Браузер запускает хост (в Windows — через saveitlocal_host.bat → wsl.exe) и общается
с ним по stdin/stdout: каждое сообщение — 4 байта длины (little-endian) и JSON.

Сообщения от расширения:
  {"cmd": "ping"}
  {"cmd": "download", "url": ..., "cookies": [...], "audioOnly": bool,
   "maxHeight": int, "preferCodec": "compat"|"size", "subfolder": str, "concurrency": int}
  {"cmd": "cancel"}
  {"cmd": "reveal", "path": "/mnt/c/..."}

Ответы хоста:
  {"type": "pong", "version": ..., "ytdlp": ...}
  {"type": "progress", "phase": "download"|"mux", "bytes": n, "total": n, "speed": n}
  {"type": "done", "path": ..., "winPath": ..., "size": n}
  {"type": "error", "message": ...}

Cookie YouTube приходят из браузера, пишутся во временный файл (только для владельца)
и удаляются сразу после завершения yt-dlp.
"""
import json
import os
import re
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time

VERSION = '1.2.0'
MAX_MESSAGE = 16 * 1024 * 1024

CONFIG_PATH = os.environ.get('SAVEITLOCAL_HOST_CONFIG') or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), 'config.json')

# Только YouTube: хост получает cookie аккаунта, и отдавать их yt-dlp для чужих
# адресов незачем.
YOUTUBE_URL = re.compile(r'^https://(?:(?:www|m|music)\.)?youtube\.com/[^\s]*$|^https://youtu\.be/[^\s]*$')
COOKIE_DOMAIN = re.compile(r'^\.?(?:[a-z0-9-]+\.)*youtube\.com$')
FORBIDDEN_COOKIE_CHARS = re.compile(r'[\t\r\n]')

# Подробный вывод последнего запуска yt-dlp (без строк прогресса и без cookie — yt-dlp -v
# их не печатает) — чтобы можно было понять, почему YouTube не отдал форматы.
LOG_NAME = 'last-run.log'
# Предупреждения yt-dlp, которые объясняют «Requested format is not available»
HINT_WARNING = re.compile(r'challenge|SABR|PO Token|formats have been skipped|missing a URL|n function|sig function', re.I)

_out_lock = threading.Lock()


def load_config():
    with open(CONFIG_PATH, encoding='utf-8') as f:
        return json.load(f)


# ---------------------------------------------------------------- протокол

def read_message(stream):
    raw = stream.read(4)
    if len(raw) < 4:
        return None
    (length,) = struct.unpack('<I', raw)
    if length > MAX_MESSAGE:
        raise ValueError('слишком большое сообщение')
    data = stream.read(length)
    if len(data) < length:
        return None
    return json.loads(data.decode('utf-8'))


def send(msg):
    data = json.dumps(msg, ensure_ascii=False).encode('utf-8')
    with _out_lock:
        sys.stdout.buffer.write(struct.pack('<I', len(data)))
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


# ---------------------------------------------------------------- cookie

def cookies_to_netscape(cookies):
    """Cookie из chrome.cookies.getAll → формат cookies.txt, который понимает yt-dlp."""
    lines = ['# Netscape HTTP Cookie File', '# Создано SaveItLocal, файл временный', '']
    for c in cookies or []:
        if not isinstance(c, dict):
            continue
        domain = str(c.get('domain', '')).lower()
        name = str(c.get('name', ''))
        value = str(c.get('value', ''))
        path = str(c.get('path') or '/')
        if not COOKIE_DOMAIN.match(domain) or not name:
            continue
        if any(FORBIDDEN_COOKIE_CHARS.search(x) for x in (domain, name, value, path)):
            continue
        host_only = bool(c.get('hostOnly'))
        if not host_only and not domain.startswith('.'):
            domain = '.' + domain
        prefix = '#HttpOnly_' if c.get('httpOnly') else ''
        expires = int(c.get('expirationDate') or 0)
        lines.append('\t'.join([
            prefix + domain,
            'FALSE' if host_only else 'TRUE',
            path,
            'TRUE' if c.get('secure') else 'FALSE',
            str(expires),
            name,
            value,
        ]))
    return '\n'.join(lines) + '\n'


def write_cookie_file(cookies):
    fd, path = tempfile.mkstemp(prefix='saveitlocal-cookies-', suffix='.txt')
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(cookies_to_netscape(cookies))
    except BaseException:
        os.unlink(path)
        raise
    return path


# ---------------------------------------------------------------- yt-dlp

def safe_subfolder(name):
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', str(name or '')).strip().strip('.')
    return name[:60]


# Выбор конкретного качества: расширение присылает поля, а строку -f собирает хост —
# так в yt-dlp не попадёт произвольный селектор.
FORMAT_ID = re.compile(r'^[\w.-]{1,40}$')
LANG = re.compile(r'^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$')
VCODEC_RE = {'h264': '^avc', 'h265': '^(hev|hvc)', 'vp9': '^vp0?9', 'av1': '^av01'}
ACODEC_RE = {'aac': '^mp4a', 'opus': '^opus'}
DEFAULT_AUDIO = 'ba[ext=m4a]/ba/b'


def format_selector(req):
    """Строка для -f по выбору пользователя или None — «лучшее» по настройкам."""
    fmt = req.get('format') if isinstance(req.get('format'), dict) else {}
    fid = str(fmt.get('id') or '')
    if not FORMAT_ID.match(fid):
        fid = ''
    if req.get('audioOnly'):
        ac = ACODEC_RE.get(fmt.get('acodec'))
        lang = str(fmt.get('lang') or '')
        parts = [fid] if fid else []
        if ac and LANG.match(lang):
            parts.append(f"ba[acodec~='{ac}'][language={lang}]")
        if ac:
            parts.append(f"ba[acodec~='{ac}']")
        return '/'.join(parts + ['ba', 'b']) if parts else DEFAULT_AUDIO

    try:
        height = max(0, int(fmt.get('height') or 0))
        fps = max(0, int(fmt.get('fps') or 0))
    except (TypeError, ValueError):
        height = fps = 0
    if not fid and not height:
        return None
    parts = []
    if fid:
        parts.append(fid if fmt.get('muxed') else f'{fid}+ba')
    if height:
        cond = [f'height={height}']
        if fps > 31:
            cond.append('fps>30')
        elif fps:
            cond.append('fps<=30')
        vc = VCODEC_RE.get(fmt.get('vcodec'))
        if vc:
            cond.append(f"vcodec~='{vc}'")
        exact = ''.join(f'[{c}]' for c in cond)
        # точно выбранный вариант → то же разрешение в другом кодеке → ближайшее ниже
        parts += [f'bv*{exact}+ba', f'b{exact}', f'bv*[height={height}]+ba', f'bv*[height<={height}]+ba']
    parts.append('b')
    return '/'.join(parts)


def build_args(cfg, req, cookie_file, out_dir):
    args = [
        cfg['ytdlp'],
        '-v', '--ignore-config', '--no-playlist',
        '--newline', '--progress', '--color', 'never',
        '--no-simulate', '--print', 'after_move:SILF %(filepath)s',
        '--progress-template',
        'download:SILP %(progress.status)s %(progress.downloaded_bytes)s '
        '%(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s',
        '--cookies', cookie_file,
        '-P', out_dir,
        '-o', '%(title).150B [%(id)s].%(ext)s',
        '-N', str(max(1, min(16, int(req.get('concurrency') or 4)))),
    ]
    if cfg.get('node'):
        args += ['--js-runtimes', 'node:' + cfg['node']]
    if cfg.get('ffmpeg'):
        args += ['--ffmpeg-location', cfg['ffmpeg']]

    selector = format_selector(req)
    if req.get('audioOnly'):
        args += ['-f', selector]
    else:
        sort = []
        max_height = int(req.get('maxHeight') or 0)
        if max_height > 0 and not selector:
            sort.append(f'res:{max_height}')
        if req.get('preferCodec', 'compat') == 'compat':
            sort += ['vcodec:h264', 'acodec:m4a']
        args += ['-f', selector or 'bv*+ba/b', '--merge-output-format', 'mp4/mkv']
        if sort:
            args += ['-S', ','.join(sort)]
    args += ['--', req['url']]
    return args


def num(s):
    try:
        return float(s)
    except (TypeError, ValueError):
        return 0.0


class Download:
    def __init__(self, cfg, req):
        self.cfg = cfg
        self.req = req
        self.proc = None
        self.cancelled = False

    def cancel(self):
        self.cancelled = True
        p = self.proc
        if p and p.poll() is None:
            try:
                os.killpg(p.pid, signal.SIGTERM)  # вместе с ffmpeg, который запускает yt-dlp
            except ProcessLookupError:
                pass

    def run(self):
        url = str(self.req.get('url') or '')
        if not YOUTUBE_URL.match(url):
            send({'type': 'error', 'message': 'Через yt-dlp можно скачивать только ссылки YouTube'})
            return
        out_dir, problem = resolve_out_dir(self.cfg, self.req)
        if problem:
            send({'type': 'error', 'message': problem})
            return
        try:
            self._run(url, out_dir)
        finally:
            if self.cancelled:
                remove_partials(out_dir, video_id_of(url))

    def _run(self, url, out_dir):

        cookie_file = write_cookie_file(self.req.get('cookies'))
        errors = []
        hints = []
        path = ''
        log = open_log()
        try:
            self.proc = subprocess.Popen(
                build_args(self.cfg, self.req, cookie_file, out_dir),
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                start_new_session=True,
            )
            last = 0.0
            for raw in self.proc.stdout:
                line = raw.decode('utf-8', 'replace').rstrip('\r\n')
                if log and not line.startswith('SILP '):
                    log.write(line + '\n')
                if line.startswith('WARNING:') and HINT_WARNING.search(line):
                    hints.append(line[8:].strip())
                if line.startswith('SILP '):
                    parts = line.split(' ')
                    status = parts[1] if len(parts) > 1 else ''
                    downloaded = num(parts[2]) if len(parts) > 2 else 0
                    total = num(parts[3]) if len(parts) > 3 else 0
                    total = total or (num(parts[4]) if len(parts) > 4 else 0)
                    speed = num(parts[5]) if len(parts) > 5 else 0
                    now = time.monotonic()
                    # после скачивания последней дорожки yt-dlp сводит их ffmpeg — это фаза «сборка»
                    phase = 'mux' if status == 'finished' else 'download'
                    if phase == 'mux' or now - last > 0.25:
                        last = now
                        send({'type': 'progress', 'phase': phase, 'bytes': int(downloaded),
                              'total': int(total), 'speed': int(speed)})
                elif line.startswith('SILF '):
                    path = line[5:]
                elif line.startswith('ERROR:'):
                    errors.append(line[6:].strip())
            rc = self.proc.wait()
        finally:
            try:
                os.unlink(cookie_file)
            except FileNotFoundError:
                pass
            if log:
                log.close()

        if self.cancelled:
            return
        if rc == 0 and path and os.path.exists(path):
            send({'type': 'done', 'path': path, 'winPath': to_windows_path(path),
                  'size': os.path.getsize(path)})
        else:
            message = errors[-1] if errors else f'yt-dlp завершился с кодом {rc}'
            if hints and hints[0] not in message:
                message += f'. Причина по словам yt-dlp: {hints[0]}'
            if log:
                message += f' (подробности: {log_path()})'
            send({'type': 'error', 'message': message})


def log_path(name=LOG_NAME):
    return os.path.join(os.path.dirname(os.path.abspath(CONFIG_PATH)), name)


def open_log(name=LOG_NAME):
    """Журнал последнего запуска, доступный только владельцу; None — если писать некуда."""
    try:
        fd = os.open(log_path(name), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        os.fchmod(fd, 0o600)
        f = os.fdopen(fd, 'w', encoding='utf-8')
        f.write(f'# SaveItLocal host {VERSION}, {time.strftime("%Y-%m-%d %H:%M:%S")}\n')
        return f
    except OSError:
        return None


FORMATS_TIMEOUT = 180


def compact_format(f):
    """Только то, что нужно попапу: без подписанных ссылок и служебных полей."""
    def n(key):
        v = f.get(key)
        return v if isinstance(v, (int, float)) and v > 0 else 0
    return {
        'id': str(f.get('format_id') or ''),
        'ext': f.get('ext') or '',
        'width': n('width'),
        'height': n('height'),
        'fps': n('fps'),
        'vcodec': f.get('vcodec') or 'none',
        'acodec': f.get('acodec') or 'none',
        'size': n('filesize') or n('filesize_approx'),
        'tbr': n('tbr'),
        'abr': n('abr'),
        'protocol': f.get('protocol') or '',
        'note': f.get('format_note') or '',
        'lang': f.get('language') or '',
        'drm': bool(f.get('has_drm')),
    }


def list_formats(cfg, req):
    """Какие форматы ролика yt-dlp реально может скачать (yt-dlp -J)."""
    url = str(req.get('url') or '')
    if not YOUTUBE_URL.match(url):
        return {'type': 'error', 'message': 'Через yt-dlp можно скачивать только ссылки YouTube'}
    cookie_file = write_cookie_file(req.get('cookies'))
    args = [cfg['ytdlp'], '-v', '--ignore-config', '--no-playlist', '-J', '--skip-download', '--cookies', cookie_file]
    if cfg.get('node'):
        args += ['--js-runtimes', 'node:' + cfg['node']]
    args += ['--', url]
    try:
        out = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, timeout=FORMATS_TIMEOUT)
    except subprocess.TimeoutExpired:
        return {'type': 'error', 'message': 'yt-dlp слишком долго получал список форматов'}
    finally:
        try:
            os.unlink(cookie_file)
        except FileNotFoundError:
            pass
    stderr = out.stderr.decode('utf-8', 'replace')
    log = open_log('last-formats.log')
    if log:
        with log:
            log.write(stderr)
    if out.returncode != 0:
        lines = stderr.splitlines()
        errors = [x[6:].strip() for x in lines if x.startswith('ERROR:')]
        hints = [x[8:].strip() for x in lines if x.startswith('WARNING:') and HINT_WARNING.search(x)]
        message = errors[-1] if errors else f'yt-dlp завершился с кодом {out.returncode}'
        if hints and hints[0] not in message:
            message += f'. Причина по словам yt-dlp: {hints[0]}'
        return {'type': 'error', 'message': message}
    try:
        info = json.loads(out.stdout)
    except ValueError:
        return {'type': 'error', 'message': 'yt-dlp вернул некорректный список форматов'}
    formats = [compact_format(f) for f in info.get('formats') or [] if isinstance(f, dict)]
    # раскадровки (storyboard) — картинки, а не видео
    formats = [f for f in formats if f['id'] and (f['vcodec'] != 'none' or f['acodec'] != 'none')
               and f['protocol'] != 'mhtml']
    return {'type': 'formats', 'id': info.get('id') or '', 'title': info.get('title') or '',
            'duration': info.get('duration') or 0, 'formats': formats}


def to_windows_path(path):
    try:
        out = subprocess.run(['wslpath', '-w', path], capture_output=True, text=True, timeout=5)
        return out.stdout.strip() if out.returncode == 0 else ''
    except (OSError, subprocess.SubprocessError):
        return ''


def to_linux_path(win_path):
    try:
        out = subprocess.run(['wslpath', '-u', win_path], capture_output=True, text=True, timeout=5)
        return out.stdout.strip() if out.returncode == 0 else ''
    except (OSError, subprocess.SubprocessError):
        return ''


# Папка Windows вида C:\... (выбранная пользователем в диалоге)
WIN_PATH = re.compile(r'^[A-Za-z]:\\[^<>"|?*\x00-\x1f]*$')


def resolve_out_dir(cfg, req):
    """Куда сохранять: выбранная пользователем папка или «Загрузки» + подпапка из настроек."""
    win = str(req.get('outDir') or '')
    if win:
        if not WIN_PATH.match(win):
            return None, 'Некорректная папка для загрузок. Выберите её заново в настройках расширения'
        path = to_linux_path(win)
        if not path or not os.path.isdir(path):
            return None, f'Папка «{win}» не найдена. Выберите другую в настройках расширения'
        return path, ''
    out_dir = cfg['outDir']
    sub = safe_subfolder(req.get('subfolder'))
    if sub:
        out_dir = os.path.join(out_dir, sub)
    os.makedirs(out_dir, exist_ok=True)
    return out_dir, ''


VIDEO_ID = re.compile(r'(?:[?&]v=|youtu\.be/|/shorts/|/live/)([\w-]{6,20})')


def video_id_of(url):
    m = VIDEO_ID.search(url)
    return m.group(1) if m else ''


def remove_partials(out_dir, video_id):
    """После отмены убирает недокачанные куски ролика (.part, дорожки .fNNN до сводки).

    Трогает только файлы с «[id]» этого ролика (шаблон имени задаёт хост) — уже готовый
    файл «Название [id].mp4» не удаляется.
    """
    if not video_id or not out_dir:
        return
    tag = f'[{video_id}]'
    try:
        names = os.listdir(out_dir)
    except OSError:
        return
    for name in names:
        if tag not in name:
            continue
        rest = name[name.index(tag) + len(tag):]
        if name.endswith(('.part', '.ytdl')) or re.match(r'^\.f[\w-]+\.', rest) or '.temp.' in rest:
            try:
                os.remove(os.path.join(out_dir, name))
            except OSError:
                pass


EXPLORER = '/mnt/c/Windows/explorer.exe'


def reveal(cfg, path):
    """Открывает Проводник с выделенным файлом. Возвращает (ok, сообщение)."""
    exe = cfg.get('explorer') or EXPLORER
    linux = path if path.startswith('/') else to_linux_path(path)
    if linux and os.path.exists(linux):
        target = to_windows_path(linux) if path.startswith('/') else path
        # '/select,' и путь — отдельными аргументами: WSL берёт в кавычки весь аргумент с
        # пробелами, а "/select,C:\a b.mp4" Проводник не разбирает (в отличие от /select, "C:\a b.mp4").
        args = [exe, '/select,', target]
    elif linux and os.path.isdir(os.path.dirname(linux)):
        # файл переместили или удалили — откроем хотя бы папку
        args = [exe, to_windows_path(os.path.dirname(linux))]
    else:
        return False, 'Файл не найден. Возможно, его переместили или удалили'
    if not args[-1]:
        return False, 'Не удалось получить путь Windows для файла'
    try:
        # Ждём завершения explorer.exe (он сразу передаёт запрос оболочке и выходит):
        # иначе хост завершится раньше, чем WSL успеет запустить его в Windows.
        # Код возврата у explorer.exe бывает 1 и при успехе — не проверяем.
        subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       timeout=20, cwd='/mnt/c' if os.path.isdir('/mnt/c') else None)
        return True, ''
    except subprocess.TimeoutExpired:
        return True, ''
    except OSError as e:
        return False, f'Не удалось открыть Проводник: {e}'


POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
# Стандартный диалог выбора папки Windows. Владелец — невидимая форма «поверх всех окон»,
# иначе диалог открывается за окном браузера.
PICK_FOLDER_PS = r'''
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = 'SaveItLocal: папка для загрузок через yt-dlp'
$d.ShowNewFolderButton = $true
if ($env:SIL_INITIAL -and (Test-Path -LiteralPath $env:SIL_INITIAL -PathType Container)) { $d.SelectedPath = $env:SIL_INITIAL }
if ($env:SIL_DRYRUN) { [Console]::Out.Write($d.SelectedPath); exit 0 }
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }
$owner.Dispose()
'''


def pick_folder(cfg, initial, subfolder='', dry_run=False):
    """Диалог выбора папки Windows. Возвращает сообщение для расширения."""
    import base64
    exe = cfg.get('powershell') or POWERSHELL
    env = dict(os.environ)
    initial = str(initial or '')
    if not WIN_PATH.match(initial):
        initial = to_windows_path(default_out_dir(cfg, subfolder)) or ''
    env['SIL_INITIAL'] = initial
    passthrough = ['SIL_INITIAL']
    if dry_run:
        env['SIL_DRYRUN'] = '1'
        passthrough.append('SIL_DRYRUN')
    # WSLENV — какие переменные WSL передаёт в запускаемые программы Windows
    env['WSLENV'] = ':'.join(filter(None, [env.get('WSLENV', ''), *passthrough]))
    encoded = base64.b64encode(PICK_FOLDER_PS.encode('utf-16-le')).decode('ascii')
    try:
        out = subprocess.run([exe, '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
                             stdin=subprocess.DEVNULL, capture_output=True, env=env, timeout=30 * 60,
                             cwd='/mnt/c' if os.path.isdir('/mnt/c') else None)
    except (OSError, subprocess.SubprocessError) as e:
        return {'type': 'error', 'message': f'Не удалось открыть диалог выбора папки: {e}'}
    path = out.stdout.decode('utf-8', 'replace').strip().lstrip('\ufeff')
    if not path:
        return {'type': 'picked', 'path': ''}  # пользователь нажал «Отмена»
    if not WIN_PATH.match(path):
        return {'type': 'error', 'message': f'Эту папку выбрать нельзя: {path}'}
    return {'type': 'picked', 'path': path}


def default_out_dir(cfg, subfolder=''):
    """Папка по умолчанию: «Загрузки» + подпапка из настроек (если она уже есть)."""
    base = cfg.get('outDir') or ''
    sub = safe_subfolder(subfolder)
    if base and sub and os.path.isdir(os.path.join(base, sub)):
        return os.path.join(base, sub)
    return base


def ytdlp_version(cfg):
    try:
        out = subprocess.run([cfg['ytdlp'], '--version'], capture_output=True, text=True, timeout=30)
        lines = [x for x in out.stdout.splitlines() if x.strip()]
        return lines[-1].strip() if lines else ''
    except (OSError, subprocess.SubprocessError):
        return ''


# ---------------------------------------------------------------- главный цикл

def main():
    try:
        cfg = load_config()
    except (OSError, ValueError) as e:
        send({'type': 'error', 'message': f'Хост не настроен ({e}). Запустите tools/wsl-host/install.sh'})
        return 1

    download = None
    worker = None
    stdin = sys.stdin.buffer
    while True:
        try:
            msg = read_message(stdin)
        except (ValueError, json.JSONDecodeError) as e:
            send({'type': 'error', 'message': f'Некорректное сообщение: {e}'})
            break
        if msg is None:
            break  # браузер закрыл соединение (отмена, закрытие браузера)
        cmd = msg.get('cmd') if isinstance(msg, dict) else None
        if cmd == 'ping':
            send({'type': 'pong', 'version': VERSION, 'ytdlp': ytdlp_version(cfg)})
        elif cmd == 'download':
            if worker and worker.is_alive():
                send({'type': 'error', 'message': 'Загрузка уже идёт'})
                continue
            download = Download(cfg, msg)

            def run(d=download):
                try:
                    d.run()
                except Exception as e:  # noqa: BLE001 — любую ошибку отдаём в расширение
                    send({'type': 'error', 'message': f'Ошибка хоста: {e}'})

            worker = threading.Thread(target=run, daemon=True)
            worker.start()
        elif cmd == 'formats':
            try:
                send(list_formats(cfg, msg))
            except Exception as e:  # noqa: BLE001
                send({'type': 'error', 'message': f'Ошибка хоста: {e}'})
        elif cmd == 'cancel':
            if download:
                download.cancel()
        elif cmd == 'reveal':
            ok, problem = reveal(cfg, str(msg.get('path') or ''))
            send({'type': 'revealed', 'ok': ok, 'message': problem})
        elif cmd == 'pickFolder':
            send(pick_folder(cfg, msg.get('initial'), msg.get('subfolder') or ''))
        else:
            send({'type': 'error', 'message': f'Неизвестная команда: {cmd}'})

    # соединение закрыто: останавливаем yt-dlp, если он ещё работает
    if download:
        download.cancel()
    if worker:
        worker.join(timeout=10)
    return 0


if __name__ == '__main__':
    sys.exit(main())
