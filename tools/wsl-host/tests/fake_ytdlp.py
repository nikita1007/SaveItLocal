#!/usr/bin/env python3
"""Поддельный yt-dlp для тестов хоста (см. test_host.py)."""
import json
import os
import sys
import time

args = sys.argv[1:]
if args == ['--version']:
    print('2099.01.01')
    sys.exit(0)

mode = os.environ.get('FAKE_YTDLP_MODE', 'ok')
cookie_file = args[args.index('--cookies') + 1]
out_dir = args[args.index('-P') + 1] if '-P' in args else ''
with open(cookie_file, encoding='utf-8') as f:
    cookies = f.read()
with open(os.environ['FAKE_YTDLP_LOG'], 'w', encoding='utf-8') as f:
    json.dump({'args': args, 'cookies': cookies, 'cookieFile': cookie_file,
               'cookieMode': os.stat(cookie_file).st_mode, 'outDir': out_dir}, f)

if '-J' in args:
    if mode == 'error':
        print('WARNING: [youtube] abc123: Some web client https formats have been skipped as they are missing a URL', file=sys.stderr)
        print('ERROR: [youtube] abc123: Sign in to confirm you’re not a bot', file=sys.stderr)
        sys.exit(1)
    print('[debug] extracting', file=sys.stderr)
    print(json.dumps({'id': 'abc123', 'title': 'Ролик', 'duration': 212, 'formats': [
        {'format_id': 'sb0', 'ext': 'mhtml', 'protocol': 'mhtml', 'vcodec': 'none', 'acodec': 'none', 'url': 'https://i.ytimg.com/sb'},
        {'format_id': '140', 'ext': 'm4a', 'protocol': 'https', 'vcodec': 'none', 'acodec': 'mp4a.40.2', 'abr': 129.5,
         'filesize': 3000000, 'language': 'ru', 'url': 'https://rr1---sn-x.googlevideo.com/videoplayback?sig=SECRET'},
        {'format_id': '137', 'ext': 'mp4', 'protocol': 'https', 'vcodec': 'avc1.640028', 'acodec': 'none', 'height': 1080,
         'width': 1920, 'fps': 30, 'filesize_approx': 40000000, 'tbr': 4000.1, 'url': 'https://rr1---sn-x.googlevideo.com/videoplayback?sig=SECRET'},
        {'format_id': '18', 'ext': 'mp4', 'protocol': 'https', 'vcodec': 'avc1.42001E', 'acodec': 'mp4a.40.2', 'height': 360,
         'width': 640, 'fps': 25, 'filesize': 5000000, 'url': 'https://rr1---sn-x.googlevideo.com/videoplayback?sig=SECRET'},
    ]}))
    sys.exit(0)

if mode == 'error':
    print('WARNING: something unrelated', flush=True)
    print('WARNING: [youtube] abc123: n challenge solving failed: Some formats may be missing', flush=True)
    print('ERROR: [youtube] abc123: Sign in to confirm you’re not a bot', flush=True)
    sys.exit(1)

if mode == 'live':
    # эфир: ffmpeg пишет MPEG-TS в .part, пока процесс не завершат
    dest = os.path.join(out_dir, 'Эфир [abc123].mp4')
    print('[download] Destination: ' + dest, flush=True)
    with open(dest + '.part', 'wb') as f:
        while True:
            f.write(b'TS' * 512)
            f.flush()
            time.sleep(0.05)

steps = 200 if mode == 'slow' else 3
if mode == 'slow':
    # недокачанная дорожка, которую хост должен убрать после отмены
    open(os.path.join(out_dir, 'Ролик [abc123].f137.mp4.part'), 'wb').close()
    print('[download] Destination: ' + os.path.join(out_dir, 'Ролик [abc123].f137.mp4'), flush=True)
for i in range(1, steps + 1):
    print(f'SILP downloading {i * 1000 // steps * 3} 3000 NA 123456.7', flush=True)
    time.sleep(0.05 if mode == 'slow' else 0.3)
print('SILP finished 3000 3000 NA NA', flush=True)
path = os.path.join(out_dir, 'Ролик [abc123].mp4')
with open(path, 'wb') as f:
    f.write(b'\0' * 3000)
open(os.path.join(out_dir, 'done.flag'), 'w').close()
# --print-to-file after_move:%(filepath)s ФАЙЛ — путь в UTF-8 (так делает настоящий yt-dlp)
if '--print-to-file' in args and mode != 'noprint':
    with open(args[args.index('--print-to-file') + 2], 'a', encoding='utf-8') as f:
        f.write(path + '\n')
if mode == 'cp1251':
    # как yt-dlp в Windows: консольный вывод в кодировке системы
    sys.stdout.buffer.write(f'SILF {path}\n'.encode('cp1251'))
    sys.stdout.flush()
elif mode != 'noprint':
    print(f'SILF {path}', flush=True)
