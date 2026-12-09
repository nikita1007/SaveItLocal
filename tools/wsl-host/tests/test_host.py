"""Тесты хоста Native Messaging: python3 -m unittest discover -s tools/wsl-host/tests

Вместо настоящего yt-dlp подставляется fake_ytdlp.py: он записывает свои аргументы
и содержимое файла cookie, печатает прогресс в формате хоста и создаёт файл.
"""
import json
import os
import stat
import struct
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
HOST = os.path.join(HERE, '..', 'saveitlocal_host.py')
FAKE = os.path.join(HERE, 'fake_ytdlp.py')
# Поддельный wslpath: настоящий есть только в WSL, а тесты должны работать и в CI
FAKE_BIN = os.path.join(HERE, 'fake_bin')

COOKIES = [
    {'domain': '.youtube.com', 'name': 'SAPISID', 'value': 'abc/def', 'path': '/', 'secure': True,
     'httpOnly': False, 'hostOnly': False, 'expirationDate': 1900000000.5},
    {'domain': 'www.youtube.com', 'name': 'PREF', 'value': 'f6=40', 'path': '/', 'secure': False,
     'httpOnly': True, 'hostOnly': True},
    {'domain': '.google.com', 'name': 'SID', 'value': 'secret', 'path': '/'},  # чужой домен — отбрасывается
    {'domain': '.youtube.com', 'name': 'BAD', 'value': 'a\tb', 'path': '/'},  # табуляция ломает формат
]


class Host:
    def __init__(self, cfg_path, env_extra=None):
        env = dict(os.environ, SAVEITLOCAL_HOST_CONFIG=cfg_path, **(env_extra or {}))
        env['PATH'] = FAKE_BIN + os.pathsep + env.get('PATH', '')
        self.p = subprocess.Popen([sys.executable, HOST], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)

    def send(self, msg):
        data = json.dumps(msg).encode()
        self.p.stdin.write(struct.pack('<I', len(data)) + data)
        self.p.stdin.flush()

    def recv(self):
        raw = self.p.stdout.read(4)
        if len(raw) < 4:
            return None
        (n,) = struct.unpack('<I', raw)
        return json.loads(self.p.stdout.read(n))

    def until(self, kind):
        seen = []
        while True:
            m = self.recv()
            if m is None:
                raise AssertionError(f'хост закрылся, не прислав {kind}: {seen}')
            seen.append(m)
            if m['type'] == kind:
                return m, seen
            if m['type'] == 'error' and kind != 'error':
                raise AssertionError(f'хост прислал ошибку вместо {kind}: {m}')

    def close(self):
        try:
            self.p.stdin.close()
        except BrokenPipeError:
            pass
        rc = self.p.wait(timeout=15)
        self.p.stdout.close()
        return rc


class HostTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='sil-host-')
        self.out = os.path.join(self.tmp, 'Downloads')
        self.log = os.path.join(self.tmp, 'fake-log.json')
        self.cfg = os.path.join(self.tmp, 'config.json')
        with open(self.cfg, 'w') as f:
            json.dump({'ytdlp': FAKE, 'node': '/usr/bin/node-test', 'ffmpeg': '/usr/bin/ffmpeg', 'outDir': self.out}, f)
        self.env = {'FAKE_YTDLP_LOG': self.log}

    def fake_log(self):
        with open(self.log) as f:
            return json.load(f)

    def test_ping(self):
        h = Host(self.cfg, self.env)
        h.send({'cmd': 'ping'})
        m, _ = h.until('pong')
        self.assertEqual(m['ytdlp'], '2099.01.01')
        self.assertEqual(h.close(), 0)

    def test_download_passes_cookies_and_settings(self):
        h = Host(self.cfg, self.env)
        h.send({'cmd': 'download', 'url': 'https://www.youtube.com/watch?v=abc123', 'cookies': COOKIES,
                'maxHeight': 1080, 'preferCodec': 'compat', 'subfolder': '../SaveItLocal', 'concurrency': 6})
        done, seen = h.until('done')
        self.assertEqual(h.close(), 0)

        self.assertTrue(done['path'].startswith(os.path.join(self.out, '_SaveItLocal')), done['path'])
        self.assertTrue(os.path.exists(done['path']))
        self.assertEqual(done['size'], 3000)
        phases = [m['phase'] for m in seen if m['type'] == 'progress']
        self.assertIn('download', phases)
        self.assertEqual(phases[-1], 'mux', 'после скачивания — фаза сборки')
        self.assertTrue(any(m['type'] == 'progress' and m['total'] == 3000 for m in seen))

        log = self.fake_log()
        args = log['args']
        self.assertEqual(args[-2:], ['--', 'https://www.youtube.com/watch?v=abc123'])
        self.assertIn('res:1080,vcodec:h264,acodec:m4a', args)
        self.assertIn('node:/usr/bin/node-test', args)
        self.assertEqual(args[args.index('-N') + 1], '6')

        cookies = log['cookies']
        self.assertIn('.youtube.com\tTRUE\t/\tTRUE\t1900000000\tSAPISID\tabc/def', cookies)
        self.assertIn('#HttpOnly_www.youtube.com\tFALSE\t/\tFALSE\t0\tPREF\tf6=40', cookies)
        self.assertNotIn('google.com', cookies, 'cookie других доменов yt-dlp не получает')
        self.assertNotIn('BAD', cookies)
        self.assertEqual(log['cookieMode'] & 0o777, 0o600, 'файл cookie доступен только владельцу')
        self.assertFalse(os.path.exists(log['cookieFile']), 'файл cookie удалён после загрузки')

    def test_audio_only(self):
        h = Host(self.cfg, self.env)
        h.send({'cmd': 'download', 'url': 'https://youtu.be/abc123', 'cookies': [], 'audioOnly': True})
        h.until('done')
        h.close()
        args = self.fake_log()['args']
        self.assertEqual(args[args.index('-f') + 1], 'ba[ext=m4a]/ba/b')
        self.assertNotIn('--merge-output-format', args)

    def test_error_message_from_ytdlp(self):
        h = Host(self.cfg, dict(self.env, FAKE_YTDLP_MODE='error'))
        h.send({'cmd': 'download', 'url': 'https://www.youtube.com/watch?v=abc123', 'cookies': COOKIES})
        m, _ = h.until('error')
        h.close()
        self.assertIn('Sign in to confirm', m['message'])
        self.assertIn('n challenge solving failed', m['message'], 'подсказка из предупреждений yt-dlp')
        self.assertNotIn('unrelated', m['message'])
        self.assertFalse(os.path.exists(self.fake_log()['cookieFile']))

        log = os.path.join(self.tmp, 'last-run.log')
        self.assertIn(log, m['message'])
        self.assertEqual(os.stat(log).st_mode & 0o777, 0o600, 'журнал доступен только владельцу')
        with open(log, encoding='utf-8') as f:
            text = f.read()
        self.assertIn('ERROR: [youtube] abc123', text)
        self.assertNotIn('abc/def', text, 'значений cookie в журнале нет')

    def test_rejects_non_youtube(self):
        h = Host(self.cfg, self.env)
        h.send({'cmd': 'download', 'url': 'https://evil.example/watch?v=1', 'cookies': COOKIES})
        m, _ = h.until('error')
        h.close()
        self.assertIn('только ссылки YouTube', m['message'])
        self.assertFalse(os.path.exists(self.log), 'yt-dlp не запускался')

    def test_cancel_and_disconnect_stop_ytdlp(self):
        os.makedirs(self.out)
        keep = [os.path.join(self.out, 'Ролик [abc123].mp4'),  # скачан раньше — не трогать
                os.path.join(self.out, 'Другой [zzz999].f1.mp4.part')]  # чужой ролик — не трогать
        for p in keep:
            open(p, 'wb').close()
        h = Host(self.cfg, dict(self.env, FAKE_YTDLP_MODE='slow'))
        h.send({'cmd': 'download', 'url': 'https://www.youtube.com/watch?v=abc123', 'cookies': COOKIES})
        h.until('progress')
        t0 = time.monotonic()
        h.send({'cmd': 'cancel'})
        self.assertEqual(h.close(), 0)
        self.assertLess(time.monotonic() - t0, 5, 'yt-dlp остановлен, а не доработал до конца')
        log = self.fake_log()
        self.assertFalse(os.path.exists(log['cookieFile']))
        self.assertFalse(os.path.exists(os.path.join(log['outDir'], 'done.flag')))
        self.assertFalse(os.path.exists(os.path.join(self.out, 'Ролик [abc123].f137.mp4.part')),
                         'недокачанный кусок убран')
        for p in keep:
            self.assertTrue(os.path.exists(p), p)

    def test_formats(self):
        h = Host(self.cfg, self.env)
        h.send({'cmd': 'formats', 'url': 'https://www.youtube.com/watch?v=abc123', 'cookies': COOKIES})
        m, _ = h.until('formats')
        h.close()
        self.assertEqual(m['title'], 'Ролик')
        ids = [f['id'] for f in m['formats']]
        self.assertEqual(ids, ['140', '137', '18'], 'раскадровка отброшена')
        f137 = m['formats'][1]
        self.assertEqual((f137['height'], f137['fps'], f137['size'], f137['acodec']), (1080, 30, 40000000, 'none'))
        self.assertEqual(m['formats'][0]['lang'], 'ru')
        self.assertNotIn('SECRET', json.dumps(m), 'подписанные ссылки в расширение не уходят')
        log = self.fake_log()
        self.assertIn('-J', log['args'])
        self.assertFalse(os.path.exists(log['cookieFile']))
        self.assertTrue(os.path.exists(os.path.join(self.tmp, 'last-formats.log')))

    def test_formats_error(self):
        h = Host(self.cfg, dict(self.env, FAKE_YTDLP_MODE='error'))
        h.send({'cmd': 'formats', 'url': 'https://www.youtube.com/watch?v=abc123', 'cookies': COOKIES})
        m, _ = h.until('error')
        h.close()
        self.assertIn('Sign in to confirm', m['message'])
        self.assertIn('missing a URL', m['message'])

    def test_download_specific_format(self):
        h = Host(self.cfg, self.env)
        h.send({'cmd': 'download', 'url': 'https://www.youtube.com/watch?v=abc123', 'cookies': [],
                'maxHeight': 720, 'format': {'id': '137', 'height': 1080, 'fps': 30, 'vcodec': 'h264'}})
        h.until('done')
        h.close()
        args = self.fake_log()['args']
        sel = args[args.index('-f') + 1]
        self.assertTrue(sel.startswith('137+ba/'), sel)
        self.assertNotIn('res:720', ' '.join(args), 'лимит автовыбора не мешает явному выбору')

    def win_cfg(self):
        with open(self.cfg) as f:
            cfg = json.load(f)
        cfg['explorer'] = cfg['powershell'] = os.path.join(HERE, 'fake_win.py')
        with open(self.cfg, 'w') as f:
            json.dump(cfg, f)
        return dict(self.env, FAKE_WIN_LOG=os.path.join(self.tmp, 'win.json'))

    def win_log(self):
        with open(os.path.join(self.tmp, 'win.json'), encoding='utf-8') as f:
            return json.load(f)

    def test_reveal_selects_file(self):
        env = self.win_cfg()
        os.makedirs(self.out)
        video = os.path.join(self.out, 'Ролик с пробелами [abc123].mp4')
        open(video, 'wb').close()
        h = Host(self.cfg, env)
        h.send({'cmd': 'reveal', 'path': video})
        m, _ = h.until('revealed')
        h.close()
        self.assertTrue(m['ok'], m)
        args = self.win_log()['args']
        self.assertEqual(args[0], '/select,', '/select, и путь — отдельными аргументами')
        self.assertTrue(args[1].endswith('Ролик с пробелами [abc123].mp4'), args)

    def test_reveal_missing_file_opens_folder(self):
        env = self.win_cfg()
        os.makedirs(self.out)
        h = Host(self.cfg, env)
        h.send({'cmd': 'reveal', 'path': os.path.join(self.out, 'удалён [abc123].mp4')})
        m, _ = h.until('revealed')
        self.assertTrue(m['ok'])
        self.assertEqual(len(self.win_log()['args']), 1, 'открыта папка без выделения')
        h.send({'cmd': 'reveal', 'path': '/nowhere/x.mp4'})
        m, _ = h.until('revealed')
        h.close()
        self.assertFalse(m['ok'])
        self.assertIn('не найден', m['message'])

    def test_pick_folder(self):
        env = self.win_cfg()
        h = Host(self.cfg, dict(env, FAKE_WIN_OUT='C:\\Видео\\YouTube'))
        h.send({'cmd': 'pickFolder', 'initial': 'C:\\Users\\u\\Downloads\\SaveItLocal'})
        m, _ = h.until('picked')
        h.close()
        self.assertEqual(m['path'], 'C:\\Видео\\YouTube')
        log = self.win_log()
        self.assertIn('-EncodedCommand', log['args'])
        self.assertEqual(log['initial'], 'C:\\Users\\u\\Downloads\\SaveItLocal')
        self.assertIn('SIL_INITIAL', log['wslenv'])

        h = Host(self.cfg, dict(env, FAKE_WIN_OUT=''))
        h.send({'cmd': 'pickFolder'})
        m, _ = h.until('picked')
        h.close()
        self.assertEqual(m['path'], '', 'нажали «Отмена»')

        h = Host(self.cfg, dict(env, FAKE_WIN_OUT='\\\\server\\share'))
        h.send({'cmd': 'pickFolder'})
        m, _ = h.until('error')
        h.close()

    def test_download_to_missing_folder(self):
        h = Host(self.cfg, self.env)
        h.send({'cmd': 'download', 'url': 'https://www.youtube.com/watch?v=abc123', 'cookies': [],
                'outDir': 'C:\\нет\\такой\\папки'})
        m, _ = h.until('error')
        h.close()
        self.assertIn('не найдена', m['message'])
        self.assertFalse(os.path.exists(self.log), 'yt-dlp не запускался')

    @unittest.skipUnless(os.path.isdir('/mnt/c/Windows'), 'нужен WSL с диском C:')
    def test_download_to_chosen_folder(self):
        target = tempfile.mkdtemp(prefix='sil-chosen-', dir='/mnt/c/Windows/Temp') if os.access('/mnt/c/Windows/Temp', os.W_OK) else None
        if not target:
            self.skipTest('нет доступной для записи папки на диске C:')
        try:
            win = subprocess.run([os.path.join(FAKE_BIN, 'wslpath'), '-w', target], capture_output=True, text=True).stdout.strip()
            h = Host(self.cfg, self.env)
            h.send({'cmd': 'download', 'url': 'https://www.youtube.com/watch?v=abc123', 'cookies': [],
                    'outDir': win, 'subfolder': 'SaveItLocal'})
            done, _ = h.until('done')
            h.close()
            self.assertEqual(os.path.dirname(done['path']), target, 'подпапка к выбранной папке не добавляется')
        finally:
            import shutil
            shutil.rmtree(target, ignore_errors=True)

    def test_missing_config(self):
        h = Host(os.path.join(self.tmp, 'nope.json'), self.env)
        m = h.recv()
        self.assertEqual(m['type'], 'error')
        self.assertIn('install.sh', m['message'])
        self.assertEqual(h.close(), 1)


if __name__ == '__main__':
    unittest.main()


class SelectorTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, os.path.join(HERE, '..'))
        import saveitlocal_host
        cls.sel = staticmethod(saveitlocal_host.format_selector)

    def test_video(self):
        s = self.sel({'format': {'id': '299', 'height': 1080, 'fps': 60, 'vcodec': 'h264'}})
        self.assertEqual(s, "299+ba/bv*[height=1080][fps>30][vcodec~='^avc']+ba/b[height=1080][fps>30][vcodec~='^avc']"
                            "/bv*[height=1080]+ba/bv*[height<=1080]+ba/b")
        self.assertEqual(self.sel({'format': {'id': '18', 'muxed': True, 'height': 360}}).split('/')[0], '18')
        self.assertTrue(self.sel({'format': {'height': 720, 'fps': 25}}).startswith('bv*[height=720][fps<=30]+ba/'))
        self.assertIsNone(self.sel({}), 'без выбора — лучшее по настройкам')

    def test_audio(self):
        self.assertEqual(self.sel({'audioOnly': True}), 'ba[ext=m4a]/ba/b')
        self.assertEqual(self.sel({'audioOnly': True, 'format': {'id': '251', 'acodec': 'opus', 'lang': 'en'}}),
                         "251/ba[acodec~='^opus'][language=en]/ba[acodec~='^opus']/ba/b")

    def test_rejects_garbage(self):
        s = self.sel({'format': {'id': "137]+ba/b[x='", 'height': 'abc', 'vcodec': "x'];rm"}})
        self.assertIsNone(s, 'мусорный id и высота отброшены')
        s = self.sel({'audioOnly': True, 'format': {'acodec': 'aac', 'lang': "en']"}})
        self.assertEqual(s, "ba[acodec~='^mp4a']/ba/b")
