// Тесты движка: HLS (VOD и эфир), сборка через настоящий libav, обработка ошибок.
// node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLang } from '../lib/i18n.js';

setLang('ru'); // тесты проверяют русские тексты
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { runJob, blobParts, setStallTimeout, Pauser } from '../lib/engine.js';
import { speedUpClock } from '../lib/fast-clock.js';
// файл из движка — куски (parts); для сравнения склеиваем
const bytes = (f) => new Uint8Array(Buffer.concat(f.parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.length))));

import { sleep, sanitizeFilename } from '../lib/util.js';

const LIBAV_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'libav');
const LIBAV_MJS = path.join(LIBAV_DIR, 'libav-6.5.7.1-h264-aac-mp3.wasm.mjs');
const LIBAV_WASM = path.join(LIBAV_DIR, 'libav-6.5.7.1-h264-aac-mp3.wasm.wasm');

async function loadLibav() {
  const m = await import(pathToFileURL(LIBAV_MJS).href);
  return m.default({ wasmurl: LIBAV_WASM });
}

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// ---------------------------------------------------------------- HTTP-сервер

const files = new Map(); // путь -> Buffer | string | (() => {status, body})
const hits = new Map();

const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://localhost').pathname;
  hits.set(p, (hits.get(p) || 0) + 1);
  let f = files.get(p);
  if (typeof f === 'function') f = f();
  if (f == null || f.status === 404) {
    res.writeHead(f?.status || 404).end();
    return;
  }
  if (f.status) {
    res.writeHead(f.status).end();
    return;
  }
  if (f.slow) {
    // отдаём сегмент медленно, двумя частями: его можно прервать посередине
    res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': f.slow.length });
    res.write(f.slow.subarray(0, 10));
    const timer = setTimeout(() => res.end(f.slow.subarray(10)), 150);
    res.on('close', () => clearTimeout(timer));
    return;
  }
  if (f.hang) {
    // отдаём заголовки и начало тела, а дальше молчим, не закрывая соединение
    res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': f.hang.length });
    res.write(f.hang.subarray(0, 100));
    return;
  }
  const type = p.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t';
  res.writeHead(200, { 'content-type': type, 'content-length': Buffer.byteLength(f) });
  res.end(f);
});
let base = '';

test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => new Promise((resolve) => {
  server.closeAllConnections();
  server.close(resolve);
}));

const seg = (n) => Buffer.from(new Uint8Array(188 * 4).fill(0x47 ^ n).map((v, i) => (i % 188 === 0 ? 0x47 : v)));

// ---------------------------------------------------------------- тесты

test('hls: VOD из TS собирается в MP4 настоящим libav', { skip: !hasFfmpeg && 'нужны ffmpeg/ffprobe для подготовки образца' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sil-hls-'));
  try {
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440',
      '-t', '6', '-c:v', 'libx264', '-g', '25', '-c:a', 'aac',
      '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
      '-hls_segment_filename', path.join(dir, 'seg%d.ts'), path.join(dir, 'index.m3u8'),
    ]);
    for (const f of fs.readdirSync(dir)) files.set(`/vod/${f}`, fs.readFileSync(path.join(dir, f)));

    const phases = new Set();
    // как в Worker сборки: без ускоренных часов ffmpeg ждёт по 10 мс на каждый пакет
    const restoreClock = speedUpClock();
    let result;
    try {
      result = await runJob(
        { kind: 'hls', url: `${base}/vod/index.m3u8`, concurrency: 2, remux: true },
        { onProgress: (p) => phases.add(p.phase), loadLibav },
      );
    } finally {
      restoreClock();
    }
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].ext, 'mp4');
    assert.ok(phases.has('mux'), 'была фаза сборки');

    const out = path.join(dir, 'out.mp4');
    fs.writeFileSync(out, bytes(result.files[0]));
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', out]));
    assert.deepEqual(probe.streams.map((s) => s.codec_type).sort(), ['audio', 'video']);
    assert.ok(Math.abs(Number(probe.format.duration) - 6) < 0.5, `длительность ${probe.format.duration}`);
    assert.match(probe.format.format_name, /mp4/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hls: в эфире пропавший сегмент (404) пропускается, запись сохраняется', async () => {
  let refresh = 0;
  const playlist = () => {
    refresh++;
    const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:1', '#EXT-X-MEDIA-SEQUENCE:0'];
    const count = Math.min(4, 2 + refresh);
    for (let i = 0; i < count; i++) lines.push('#EXTINF:1.0,', `s${i}.ts`);
    if (count === 4) lines.push('#EXT-X-ENDLIST');
    return lines.join('\n');
  };
  files.set('/live/index.m3u8', playlist);
  files.set('/live/s0.ts', seg(0));
  files.set('/live/s1.ts', { status: 404 }); // успел выпасть из окна эфира
  files.set('/live/s2.ts', seg(2));
  files.set('/live/s3.ts', seg(3));

  const result = await runJob({ kind: 'hls', url: `${base}/live/index.m3u8`, concurrency: 2 }, { onProgress: () => {} });
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].ext, 'ts');
  assert.deepEqual(Buffer.from(bytes(result.files[0])), Buffer.concat([seg(0), seg(2), seg(3)]));
});

test('сборка: ошибка записи входного файла не блокирует следующие сборки', async () => {
  let terminated = 0;
  const brokenLibav = async () => ({
    writeFile() {
      throw new Error('out of memory');
    },
    async ffmpeg() {
      return 0;
    },
    readFile() {
      throw new Error('нет файла');
    },
    unlink() {},
    terminate() {
      terminated++;
    },
  });
  files.set('/one/index.m3u8', '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\na.ts\n#EXT-X-ENDLIST\n');
  files.set('/one/a.ts', seg(1));
  const result = await runJob({ kind: 'hls', url: `${base}/one/index.m3u8` }, { onProgress: () => {}, loadLibav: brokenLibav });
  assert.equal(terminated, 1, 'terminate() освобождает очередь сборки в offscreen');
  assert.equal(result.files[0].ext, 'ts', 'без сборки файл сохраняется как есть');
});

test('yt: 403 на звуковой дорожке даёт понятную ошибку', async () => {
  files.set('/yt/video', Buffer.alloc(4096, 1));
  files.set('/yt/audio', { status: 403 });
  await assert.rejects(
    () => runJob({
      kind: 'yt', url: `${base}/yt/video`, size: 0, mime: 'video/mp4', audioUrl: `${base}/yt/audio`, audioSize: 0, audioMime: 'audio/mp4',
    }, { onProgress: () => {} }),
    /YouTube отклонил ссылку/,
  );
});

test('sleep: уже отменённый сигнал и снятие слушателя', async () => {
  const ac = new AbortController();
  ac.abort();
  const t0 = Date.now();
  await assert.rejects(() => sleep(5000, ac.signal));
  assert.ok(Date.now() - t0 < 1000, 'не ждёт таймер, если сигнал уже отменён');

  let added = 0;
  let removed = 0;
  const live = new AbortController();
  const { signal } = live;
  const add = signal.addEventListener.bind(signal);
  const rem = signal.removeEventListener.bind(signal);
  signal.addEventListener = (...a) => (added++, add(...a));
  signal.removeEventListener = (...a) => (removed++, rem(...a));
  for (let i = 0; i < 5; i++) await sleep(1, signal);
  assert.equal(added, 5);
  assert.equal(removed, 5, 'слушатели не копятся');
});

test('sanitizeFilename: после обрезки не остаётся точки на конце и половинки эмодзи', () => {
  assert.equal(sanitizeFilename('a'.repeat(9) + '. хвост', 10), 'a'.repeat(9));
  const s = sanitizeFilename('x'.repeat(9) + '😀😀', 10);
  assert.equal(s, 'x'.repeat(9) + '😀');
  assert.equal(sanitizeFilename('...'), 'video');
});

test('blobParts: большой массив режется на подмассивы без копирования, порядок сохраняется', () => {
  const big = new Uint8Array(25).map((_, i) => i);
  const small = new Uint8Array([100, 101]);
  const parts = blobParts([small, big, small], 10);
  assert.deepEqual(parts.map((p) => p.length), [2, 10, 10, 5, 2], 'ни один кусок не больше лимита');
  assert.equal(parts[1].buffer, big.buffer, 'подмассив смотрит в тот же буфер');
  assert.deepEqual([...Buffer.concat(parts.map((p) => Buffer.from(p)))], [100, 101, ...big, 100, 101]);
});

// Ошибка с рутуба: файл больше 2 ГБ, new Blob([один массив]) падает с «exceeds the supported range».
// Движок отдаёт файл кусками, и Blob из них собирается (без настоящих 2 ГБ: лимит в тесте
// имитируется тем, что Blob получает только куски не больше заданного размера).
test('большой HLS без сборки сохраняется кусками, а не одним массивом', async () => {
  const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:1'];
  for (let i = 0; i < 20; i++) {
    files.set(`/many/s${i}.ts`, seg(i));
    lines.push('#EXTINF:1.0,', `s${i}.ts`);
  }
  lines.push('#EXT-X-ENDLIST');
  files.set('/many/index.m3u8', lines.join('\n'));
  const result = await runJob({ kind: 'hls', url: `${base}/many/index.m3u8`, remux: false }, { onProgress: () => {} });
  const f = result.files[0];
  assert.equal(f.parts.length, 20, 'каждый сегмент — отдельный кусок');
  assert.equal(f.size, 20 * 188 * 4);
  const blob = new Blob(blobParts(f.parts, 1000));
  assert.equal(blob.size, f.size);
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), Buffer.concat(Array.from({ length: 20 }, (_, i) => seg(i))));
});

// Зависание на 93%: сервер прислал начало сегмента и замолчал, не закрыв соединение.
// Раньше такой fetch ждал вечно; теперь после простоя запрос повторяется.
test('сегмент, который перестал приходить, запрашивается заново', async () => {
  setStallTimeout(300);
  try {
    let tries = 0;
    files.set('/stall/index.m3u8', '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\na.ts\n#EXTINF:1.0,\nb.ts\n#EXT-X-ENDLIST\n');
    files.set('/stall/a.ts', seg(1));
    files.set('/stall/b.ts', () => (++tries === 1 ? { hang: seg(2) } : seg(2)));
    const t0 = Date.now();
    const result = await runJob({ kind: 'hls', url: `${base}/stall/index.m3u8`, remux: false }, { onProgress: () => {} });
    assert.equal(tries, 2, 'зависший запрос повторён');
    assert.ok(Date.now() - t0 < 5000);
    assert.deepEqual(Buffer.from(bytes(result.files[0])), Buffer.concat([seg(1), seg(2)]));
  } finally {
    setStallTimeout(30000);
  }
});

test('отмена задачи прерывает и зависший запрос', async () => {
  files.set('/hang/index.m3u8', '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\na.ts\n#EXT-X-ENDLIST\n');
  files.set('/hang/a.ts', { hang: seg(3) });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const t0 = Date.now();
  await assert.rejects(() => runJob({ kind: 'hls', url: `${base}/hang/index.m3u8` }, { signal: ac.signal, onProgress: () => {} }), { name: 'AbortError' });
  assert.ok(Date.now() - t0 < 2000);
});

// Worker сборки забирает массив без копирования (transfer). Если ffmpeg не справился,
// дорожка возвращается из файловой системы Worker и сохраняется «как есть».
function transferringLibav({ failFfmpeg = true, loseFiles = false } = {}) {
  return async () => {
    const fsys = new Map();
    return {
      async writeFile(name, data) {
        // как postMessage(..., [data.buffer]): исходный массив становится пустым
        fsys.set(name, structuredClone(data, { transfer: [data.buffer] }));
      },
      async ffmpeg() {
        if (loseFiles) fsys.clear();
        return failFfmpeg ? 1 : 0;
      },
      async readFile(name) {
        if (!fsys.has(name)) throw new Error('нет файла');
        return fsys.get(name).slice();
      },
      async unlink(name) {
        fsys.delete(name);
      },
      terminate() {},
    };
  };
}

test('неудачная сборка в Worker: дорожка возвращается и сохраняется как .ts', async () => {
  files.set('/back/index.m3u8', '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\na.ts\n#EXTINF:1.0,\nb.ts\n#EXT-X-ENDLIST\n');
  files.set('/back/a.ts', seg(4));
  files.set('/back/b.ts', seg(5));
  const result = await runJob({ kind: 'hls', url: `${base}/back/index.m3u8` }, { onProgress: () => {}, loadLibav: transferringLibav() });
  assert.equal(result.files[0].ext, 'ts');
  assert.deepEqual(Buffer.from(bytes(result.files[0])), Buffer.concat([seg(4), seg(5)]));
});

test('если дорожку вернуть нельзя, задача падает понятной ошибкой, а не пустым файлом', async () => {
  files.set('/lost/index.m3u8', '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\na.ts\n#EXT-X-ENDLIST\n');
  files.set('/lost/a.ts', seg(6));
  await assert.rejects(
    () => runJob({ kind: 'hls', url: `${base}/lost/index.m3u8` }, { onProgress: () => {}, loadLibav: transferringLibav({ loseFiles: true }) }),
    /Не удалось собрать файл/,
  );
});

// Пауза: текущие запросы прерываются, новые не начинаются, пока не нажали «Продолжить»;
// прерванные куски запрашиваются заново, и файл получается целым.
test('пауза и продолжение загрузки HLS', async () => {
  const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:1'];
  for (let i = 0; i < 12; i++) {
    files.set(`/pause/s${i}.ts`, { slow: seg(i) });
    lines.push('#EXTINF:1.0,', `s${i}.ts`);
  }
  lines.push('#EXT-X-ENDLIST');
  files.set('/pause/index.m3u8', lines.join('\n'));
  const count = () => [...hits].filter(([p]) => p.startsWith('/pause/s')).reduce((a, [, n]) => a + n, 0);

  const pauser = new Pauser();
  let last = {};
  const run = runJob({ kind: 'hls', url: `${base}/pause/index.m3u8`, concurrency: 3, remux: false }, {
    onProgress: (p) => (last = p), pauser,
  });
  await sleep(200);
  pauser.pause();
  await sleep(100);
  const during = count();
  await sleep(400);
  assert.equal(count(), during, 'на паузе новых запросов нет');
  assert.ok(last.done < 12, 'загрузка не закончилась сама');
  pauser.resume();
  const result = await run;
  assert.deepEqual(Buffer.from(bytes(result.files[0])), Buffer.concat(Array.from({ length: 12 }, (_, i) => seg(i))));
  assert.ok(count() > 12, 'прерванные паузой куски запрошены заново');
});

test('отмена задачи на паузе', async () => {
  files.set('/pc/index.m3u8', '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\na.ts\n#EXTINF:1.0,\nb.ts\n#EXT-X-ENDLIST\n');
  files.set('/pc/a.ts', { slow: seg(1) });
  files.set('/pc/b.ts', { slow: seg(2) });
  const pauser = new Pauser();
  const ac = new AbortController();
  const run = runJob({ kind: 'hls', url: `${base}/pc/index.m3u8`, concurrency: 1 }, { onProgress: () => {}, pauser, signal: ac.signal });
  await sleep(50);
  pauser.pause();
  await sleep(50);
  ac.abort();
  await assert.rejects(run, { name: 'AbortError' });
});

// ---------------------------------------------------------------- музыка: поток только со звуком

for (const [codec, ext] of [['aac', 'm4a'], ['libmp3lame', 'mp3']]) {
  test(`hls: поток без видео (${codec}) сохраняется как .${ext} с тегами трека`, { skip: !hasFfmpeg && 'нужны ffmpeg/ffprobe' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sil-music-'));
    try {
      execFileSync('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '6',
        '-c:a', codec, '-b:a', '128k', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
        '-hls_segment_filename', path.join(dir, 'seg%d.ts'), path.join(dir, 'index.m3u8'),
      ]);
      for (const f of fs.readdirSync(dir)) files.set(`/music-${ext}/${f}`, fs.readFileSync(path.join(dir, f)));
      const restoreClock = speedUpClock();
      let result;
      try {
        result = await runJob({
          kind: 'hls', url: `${base}/music-${ext}/index.m3u8`, concurrency: 2, remux: true,
          tags: { title: 'Песня', artist: 'Исполнитель', album: 'Альбом' },
        }, { loadLibav });
      } finally {
        restoreClock();
      }
      assert.equal(result.files[0].ext, ext);
      const out = path.join(dir, `out.${ext}`);
      fs.writeFileSync(out, bytes(result.files[0]));
      const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', out]));
      assert.deepEqual(probe.streams.map((s) => s.codec_type), ['audio']);
      const tags = Object.fromEntries(Object.entries(probe.format.tags || {}).map(([k, v]) => [k.toLowerCase(), v]));
      assert.equal(tags.title, 'Песня');
      assert.equal(tags.artist, 'Исполнитель');
      assert.equal(tags.album, 'Альбом');
      assert.ok(Math.abs(Number(probe.format.duration) - 6) < 0.5, `длительность ${probe.format.duration}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
