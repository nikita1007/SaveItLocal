// Тесты движка на YouTube-задачах: настоящий HTTP-сервер с поддержкой Range.
// node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLang } from '../lib/i18n.js';

setLang('ru'); // тесты проверяют русские тексты
import http from 'node:http';

import { runJob } from '../lib/engine.js';
// файл из движка — куски (parts); для сравнения склеиваем
const bytes = (f) => new Uint8Array(Buffer.concat(f.parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.length))));


function makeData(size, seed) {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 31 + seed) & 0xff;
  return buf;
}

// 8 МБ + хвост: гарантирует два куска при скачивании по Range
const VIDEO = makeData(8 * 1024 * 1024 + 12345, 7);
const AUDIO = makeData(700 * 1024, 3);

const routes = { '/video': VIDEO, '/audio': AUDIO, '/flaky': AUDIO, '/nolen': AUDIO, '/forbidden': AUDIO };
const hits = new Map();
let flakyFirst = true;

function handler(req, res) {
  const path = new URL(req.url, 'http://localhost').pathname;
  const data = routes[path];
  hits.set(path, (hits.get(path) || 0) + 1);
  if (!data) {
    res.writeHead(404).end();
    return;
  }
  if (path === '/forbidden') {
    res.writeHead(403).end();
    return;
  }
  if (path === '/flaky' && flakyFirst) {
    // googlevideo иногда отдаёт 206 с пустым телом — движок должен повторить запрос
    flakyFirst = false;
    res.writeHead(206, { 'content-range': `bytes 0-0/${data.length}` });
    res.end();
    return;
  }
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  if (!m) {
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': data.length });
    res.end(Buffer.from(data));
    return;
  }
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : data.length - 1;
  const slice = data.subarray(start, end + 1);
  res.writeHead(206, {
    'content-type': 'video/mp4',
    'content-length': slice.length,
    'content-range': `bytes ${start}-${end}/${data.length}`,
  });
  res.end(Buffer.from(slice));
}

const server = http.createServer(handler);
let base = '';

test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

test('yt: видео и звук качаются по Range и склеиваются в исходные байты', async () => {
  const phases = new Set();
  const result = await runJob(
    {
      kind: 'yt',
      url: `${base}/video`,
      size: VIDEO.length,
      mime: 'video/mp4',
      audioUrl: `${base}/audio`,
      audioSize: AUDIO.length,
      audioMime: 'audio/mp4',
      concurrency: 3,
    },
    { onProgress: (p) => phases.add(p.phase) },
  );

  assert.equal(result.files.length, 2, 'без ffmpeg сохраняются две дорожки');
  const video = result.files.find((f) => f.suffix === '.video');
  const audio = result.files.find((f) => f.suffix === '.audio');
  assert.deepEqual(bytes(video), VIDEO);
  assert.ok(video.parts.length >= 2, 'видео хранится кусками, а не одним массивом');
  assert.equal(video.size, VIDEO.length);
  assert.equal(video.ext, 'mp4');
  assert.deepEqual(bytes(audio), AUDIO);
  assert.equal(audio.ext, 'mp4');
  // содержимое видео должно было прийти несколькими запросами
  assert.ok((hits.get('/video') || 0) >= 2, `запросов к /video: ${hits.get('/video')}`);
  assert.ok(phases.has('download'));
});

test('yt: пустой ответ 206 повторяется', async () => {
  const result = await runJob(
    { kind: 'yt', url: `${base}/flaky`, size: AUDIO.length, mime: 'audio/mp4', audioOnly: true },
    { onProgress: () => {} },
  );
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].suffix, '');
  assert.deepEqual(bytes(result.files[0]), AUDIO);
  assert.ok((hits.get('/flaky') || 0) >= 2, 'нужен повторный запрос куска');
});

test('yt: неизвестный размер — одним запросом без Range', async () => {
  const result = await runJob({ kind: 'yt', url: `${base}/nolen`, size: 0, mime: 'audio/mp4' }, { onProgress: () => {} });
  assert.deepEqual(bytes(result.files[0]), AUDIO);
  assert.equal(hits.get('/nolen'), 1);
});

test('yt: 403 превращается в понятную ошибку', async () => {
  await assert.rejects(
    () => runJob({ kind: 'yt', url: `${base}/forbidden`, size: 1000, mime: 'video/mp4' }, { onProgress: () => {} }),
    (e) => /YouTube отклонил ссылку/.test(e.message) && e.code === 'http',
  );
});
