// Очередь загрузок и пауза: лимит одновременных задач, автозапуск следующей, пауза и
// продолжение для прямых файлов (chrome.downloads), потоков (движок в офскрине) и yt-dlp.
// node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';

// ---------------------------------------------------------------- заглушка chrome

const store = { session: {}, local: { settings: { maxJobs: 2, lang: 'ru' } } };
const listeners = {};
const offscreenMsgs = []; // что фон отправил офскрину
const dl = new Map(); // id -> { opts, state, paused }
const dlCalls = []; // pause/resume/cancel
let dlSeq = 1;
const nativePorts = [];
const nativeOneShot = [];
let hostVersion = '2.1.0';

function fakePort() {
  const msgL = [];
  const discL = [];
  const port = {
    posted: [],
    disconnected: false,
    onMessage: { addListener: (cb) => msgL.push(cb) },
    onDisconnect: { addListener: (cb) => discL.push(cb) },
    postMessage: (m) => port.posted.push(m),
    disconnect() {
      port.disconnected = true;
    },
    emit: (m) => msgL.forEach((cb) => cb(m)),
  };
  return port;
}

const storageArea = (map) => ({
  async get(key) {
    const out = {};
    for (const k of Array.isArray(key) ? key : [key]) if (k in map) out[k] = map[k];
    return out;
  },
  async set(obj) {
    Object.assign(map, obj);
  },
});

globalThis.chrome = {
  i18n: { getUILanguage: () => 'ru' },
  tabs: { TAB_ID_NONE: -1, onUpdated: { addListener() {} }, onRemoved: { addListener() {} } },
  storage: { session: storageArea(store.session), local: storageArea(store.local), onChanged: { addListener() {} } },
  runtime: {
    onMessage: { addListener: (cb) => (listeners.message = cb) },
    onInstalled: { addListener() {} },
    getContexts: async () => [{}], // офскрин уже открыт
    getURL: (p) => `chrome-extension://test/${p}`,
    async sendMessage(msg) {
      if (msg.target === 'offscreen') offscreenMsgs.push(msg);
      return { ok: true };
    },
    lastError: undefined,
    connectNative() {
      const p = fakePort();
      nativePorts.push(p);
      return p;
    },
    async sendNativeMessage(name, msg) {
      nativeOneShot.push(msg);
      if (msg.cmd === 'ping') return { type: 'pong', version: hostVersion, ytdlp: '2026.11.23' };
      if (msg.cmd === 'discard') return { type: 'discarded', removed: 1 };
      if (msg.cmd === 'formats') return { type: 'error', message: 'нет' };
      return {};
    },
  },
  cookies: { getAll: async () => [] },
  webRequest: {
    onSendHeaders: { addListener() {} },
    onResponseStarted: { addListener() {} },
    onErrorOccurred: { addListener() {} },
  },
  action: { setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {}, setIcon: async () => {} },
  declarativeNetRequest: { updateSessionRules: async () => {} },
  offscreen: { createDocument: async () => {}, closeDocument: async () => {} },
  downloads: {
    async download(opts) {
      const id = dlSeq++;
      dl.set(id, { opts, state: 'in_progress', paused: false });
      return id;
    },
    async search({ id, state }) {
      return [...dl.entries()]
        .filter(([i, d]) => (id == null || i === id) && (state == null || d.state === state))
        .map(([i, d]) => ({ id: i, state: d.state, bytesReceived: 0, totalBytes: 0 }));
    },
    async pause(id) {
      dlCalls.push(['pause', id]);
      dl.get(id).paused = true;
    },
    async resume(id) {
      dlCalls.push(['resume', id]);
      dl.get(id).paused = false;
    },
    async cancel(id) {
      dlCalls.push(['cancel', id]);
      dl.get(id).state = 'interrupted';
    },
    show() {},
    onChanged: { addListener: (cb) => (listeners.dlChanged = cb) },
  },
  notifications: { create: async () => {} },
  contextMenus: { create() {}, removeAll() {}, update() {}, onClicked: { addListener() {} } },
};

// прямые файлы и HLS-плейлист, которые «находит» страница
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.endsWith('.m3u8')) {
    return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\na.ts\n#EXT-X-ENDLIST\n', {
      status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    });
  }
  return new Response(null, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '5000000' } });
};

await import('../background.js');

// ---------------------------------------------------------------- помощники

function dispatch(msg, sender = {}) {
  return new Promise((resolve, reject) => {
    listeners.message(msg, sender, (r) => (r && r.ok === false ? reject(new Error(r.error)) : resolve(r)));
  });
}
const tick = () => new Promise((r) => setTimeout(r, 30));
const TAB = 7;

async function jobs() {
  const { state } = await dispatch({ cmd: 'getState', tabId: TAB });
  return Object.fromEntries(state.jobs.map((j) => [j.id, j]));
}

async function finishDownload(id) {
  dl.get(id).state = 'complete';
  await listeners.dlChanged({ id, state: { current: 'complete' } });
  await tick();
}

// ---------------------------------------------------------------- тесты

test('очередь: не больше maxJobs одновременно, следующая стартует сама, пауза освобождает место', async () => {
  const media = ['a', 'b', 'c'].map((n) => ({ url: `https://cdn.example/${n}.mp4` }));
  media.push({ url: 'https://cdn.example/s/index.m3u8' });
  await dispatch({ cmd: 'pageMedia', isTop: true, title: 'Сериал', media }, { tab: { id: TAB }, url: 'https://site.example/page' });
  await tick();
  const { state } = await dispatch({ cmd: 'getState', tabId: TAB });
  const byUrl = Object.fromEntries(state.items.map((i) => [i.url, i]));
  assert.equal(state.items.length, 4);

  const ids = {};
  for (const n of ['a', 'b', 'c']) {
    const { job } = await dispatch({ cmd: 'download', tabId: TAB, itemId: byUrl[`https://cdn.example/${n}.mp4`].id });
    ids[n] = job.id;
  }
  const { job: hlsJob } = await dispatch({ cmd: 'download', tabId: TAB, itemId: byUrl['https://cdn.example/s/index.m3u8'].id });
  await tick();

  // лимит 2: качаются a и b, c и поток ждут
  assert.deepEqual([...dl.values()].map((d) => d.opts.url), ['https://cdn.example/a.mp4', 'https://cdn.example/b.mp4']);
  let js = Object.values(await jobs());
  const st = (id) => js.find((j) => j.id === id).status;
  assert.equal(st(ids.c), 'queued');
  assert.equal(st(hlsJob.id), 'queued');
  assert.ok(js.every((j) => !('launch' in j)), 'внутренние данные запуска в попап не уходят');

  // a закончилась: стартует c (по порядку добавления), поток ждёт дальше
  await finishDownload(1);
  js = Object.values(await jobs());
  assert.equal(st(ids.a), 'done');
  assert.equal(st(ids.c), 'running');
  assert.equal(dl.get(3).opts.url, 'https://cdn.example/c.mp4');
  assert.equal(st(hlsJob.id), 'queued');

  // пауза c: Chrome ставит файл на паузу, место занимает поток
  await dispatch({ cmd: 'pause', jobId: ids.c });
  await tick();
  js = Object.values(await jobs());
  assert.deepEqual(dlCalls.at(-1), ['pause', 3]);
  assert.equal(st(ids.c), 'paused');
  assert.equal(st(hlsJob.id), 'running');
  const start = offscreenMsgs.find((m) => m.cmd === 'start');
  assert.equal(start.spec.jobId, hlsJob.id);
  assert.equal(start.spec.concurrency, 6, 'настройки берутся в момент запуска');

  // продолжить c при занятых местах: ждёт в очереди
  await dispatch({ cmd: 'resume', jobId: ids.c });
  await tick();
  js = Object.values(await jobs());
  assert.equal(st(ids.c), 'queued');
  assert.ok(!dlCalls.some(([op]) => op === 'resume'));

  // пауза потока: офскрин получает pause; место сразу занимает c и продолжается
  await dispatch({ cmd: 'pause', jobId: hlsJob.id });
  await tick();
  js = Object.values(await jobs());
  assert.equal(offscreenMsgs.at(-1).cmd, 'pause');
  assert.equal(st(hlsJob.id), 'paused');
  assert.equal(st(ids.c), 'running');
  assert.deepEqual(dlCalls.at(-1), ['resume', 3]);

  // b отменили: поток продолжается с того же места (resume, а не новый start)
  await dispatch({ cmd: 'resume', jobId: hlsJob.id });
  await tick();
  js = Object.values(await jobs());
  assert.equal(st(hlsJob.id), 'queued', 'места заняты (b и c)');
  await dispatch({ cmd: 'cancel', jobId: ids.b });
  await tick();
  js = Object.values(await jobs());
  assert.equal(st(hlsJob.id), 'running');
  assert.equal(offscreenMsgs.at(-1).cmd, 'resume');
  assert.equal(offscreenMsgs.filter((m) => m.cmd === 'start').length, 1);

  // прогресс от офскрина на паузе статус не возвращает в «running»
  await dispatch({ cmd: 'pause', jobId: hlsJob.id });
  await dispatch({ cmd: 'jobProgress', jobId: hlsJob.id, progress: { phase: 'download', done: 1, total: 1, bytes: 10 } });
  js = Object.values(await jobs());
  assert.equal(st(hlsJob.id), 'paused');
  await dispatch({ cmd: 'cancel', jobId: hlsJob.id });
  await tick();
  assert.equal(offscreenMsgs.at(-1).cmd, 'cancel');
});

test('пауза из очереди: задача не стартует, пока её не продолжат', async () => {
  await dispatch({ cmd: 'pageMedia', isTop: true, media: ['d', 'e', 'f'].map((n) => ({ url: `https://cdn.example/${n}.mp4` })) },
    { tab: { id: TAB }, url: 'https://site.example/page' });
  await tick();
  const { state } = await dispatch({ cmd: 'getState', tabId: TAB });
  const item = (n) => state.items.find((i) => i.url === `https://cdn.example/${n}.mp4`);
  // сейчас занято одно место (c); d займёт второе, e и f — в очередь
  const d = (await dispatch({ cmd: 'download', tabId: TAB, itemId: item('d').id })).job.id;
  const e = (await dispatch({ cmd: 'download', tabId: TAB, itemId: item('e').id })).job.id;
  const f = (await dispatch({ cmd: 'download', tabId: TAB, itemId: item('f').id })).job.id;
  await tick();
  const byId = async () => Object.fromEntries((await dispatch({ cmd: 'getState', tabId: TAB })).state.jobs.map((j) => [j.id, j]));
  let js = await byId();
  assert.equal(js[d].status, 'running');
  assert.equal(js[e].status, 'queued');
  assert.ok(js[e].canPause, 'задачу в очереди можно поставить на паузу');

  await dispatch({ cmd: 'pause', jobId: e });
  const dId = [...dl.entries()].find(([, x]) => x.opts.url.endsWith('/d.mp4'))[0];
  await finishDownload(dId);
  js = await byId();
  assert.equal(js[e].status, 'paused', 'остановленная вручную задача сама не стартует');
  assert.equal(js[f].status, 'running', 'место заняла следующая');
});

test('yt-dlp: пауза останавливает хост, продолжение запускает тот же запрос, отмена на паузе убирает недокачанное', async () => {
  await dispatch({ cmd: 'saveSettings', settings: { ...store.local.settings, maxJobs: 10 } });
  await dispatch({ cmd: 'ytdlpCheck' });
  const { job } = await dispatch({ cmd: 'ytdlp', tabId: TAB, videoId: 'vid1', audioOnly: false });
  await tick();
  const p1 = nativePorts.at(-1);
  const req = p1.posted[0];
  assert.equal(req.cmd, 'download');
  assert.match(req.url, /v=vid1/);
  let j = (await dispatch({ cmd: 'getState', tabId: TAB })).state.jobs.find((x) => x.id === job.id);
  assert.ok(j.canPause);

  await dispatch({ cmd: 'pause', jobId: job.id });
  assert.deepEqual(p1.posted.at(-1), { cmd: 'pause' });
  // хост ещё останавливает yt-dlp: «Продолжить» не должен запустить второй процесс
  await dispatch({ cmd: 'resume', jobId: job.id });
  await tick();
  assert.equal(nativePorts.at(-1), p1);
  p1.emit({ type: 'paused', partials: ['C:\\Загрузки\\Ролик [vid1].f137.mp4'] });
  await tick();
  assert.ok(p1.disconnected);
  const p2 = nativePorts.at(-1);
  assert.notEqual(p2, p1, 'после ответа хоста задача продолжилась новым запуском');
  assert.deepEqual({ ...p2.posted[0], cookies: undefined }, { ...req, cookies: undefined }, 'тот же запрос: yt-dlp докачает файлы');

  await dispatch({ cmd: 'pause', jobId: job.id });
  p2.emit({ type: 'paused', partials: ['C:\\Загрузки\\Ролик [vid1].f140.m4a'] });
  await tick();
  await dispatch({ cmd: 'cancel', jobId: job.id });
  await tick();
  const discard = nativeOneShot.find((m) => m.cmd === 'discard');
  assert.deepEqual(discard.paths, ['C:\\Загрузки\\Ролик [vid1].f137.mp4', 'C:\\Загрузки\\Ролик [vid1].f140.m4a']);
  assert.match(discard.url, /v=vid1/);
});

test('yt-dlp: со старым помощником (без паузы) кнопки паузы нет', async () => {
  hostVersion = '2.0.0';
  await dispatch({ cmd: 'ytdlpCheck' });
  const { job } = await dispatch({ cmd: 'ytdlp', tabId: TAB, videoId: 'vid2', audioOnly: false });
  await tick();
  const j = (await dispatch({ cmd: 'getState', tabId: TAB })).state.jobs.find((x) => x.id === job.id);
  assert.equal(j.status, 'running');
  assert.equal(j.canPause, false);
  await dispatch({ cmd: 'pause', jobId: job.id });
  assert.equal(nativePorts.at(-1).posted.some((m) => m.cmd === 'pause'), false);
});
