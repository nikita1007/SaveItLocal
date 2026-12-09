// Интеграционный тест service worker'а: подменяем chrome.* и проигрываем события
// страницы YouTube (данные плеера + реальный запрос к googlevideo).
// node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';

// ---------------------------------------------------------------- заглушка chrome

const store = { session: {}, local: {} };
const listeners = {};
const sent = [];
const downloads = [];
let downloadSeq = 1;
const nativePorts = [];
const nativeOneShot = [];
const tabMessages = []; // chrome.tabs.sendMessage: просьбы скриптам страниц
let pickedFolder = 'C:\\Видео\\YouTube';
let pongExtra = {}; // что ещё сообщает помощник в ответ на ping (например, features)
const COOKIE_JAR = [
  { domain: '.youtube.com', name: 'SAPISID', value: 's1', path: '/', secure: true, httpOnly: false, hostOnly: false, expirationDate: 1900000000 },
  { domain: 'www.youtube.com', name: 'PREF', value: 'p', path: '/', secure: true, httpOnly: true, hostOnly: true },
];

/** Порт Native Messaging: записывает отправленное и умеет имитировать ответы хоста. */
function fakePort(name) {
  const msgL = [];
  const discL = [];
  const port = {
    name,
    posted: [],
    disconnected: false,
    onMessage: { addListener: (cb) => msgL.push(cb) },
    onDisconnect: { addListener: (cb) => discL.push(cb) },
    postMessage(m) {
      port.posted.push(m);
    },
    disconnect() {
      port.disconnected = true;
    },
    emit(m) {
      for (const cb of msgL) cb(m);
    },
    drop(error) {
      globalThis.chrome.runtime.lastError = error ? { message: error } : undefined;
      for (const cb of discL) cb(port);
      globalThis.chrome.runtime.lastError = undefined;
    },
  };
  return port;
}

function storageArea(map) {
  return {
    async get(key) {
      if (key == null) return { ...map };
      const keys = Array.isArray(key) ? key : [key];
      const out = {};
      for (const k of keys) if (k in map) out[k] = map[k];
      return out;
    },
    async set(obj) {
      Object.assign(map, obj);
    },
  };
}

globalThis.chrome = {
  i18n: { getUILanguage: () => 'ru' },
  tabs: {
    TAB_ID_NONE: -1,
    async sendMessage(tabId, msg) {
      tabMessages.push({ tabId, msg });
    },
    onUpdated: { addListener: (cb) => (listeners.updated = cb) },
    onRemoved: { addListener() {} },
  },
  storage: {
    session: storageArea(store.session),
    local: storageArea(store.local),
    onChanged: { addListener() {} },
  },
  runtime: {
    onMessage: { addListener: (cb) => (listeners.message = cb) },
    onInstalled: { addListener() {} },
    getContexts: async () => [],
    getURL: (p) => `chrome-extension://test/${p}`,
    async sendMessage(msg) {
      sent.push(msg);
      return { ok: true };
    },
    lastError: undefined,
    connectNative(name) {
      const port = fakePort(name);
      nativePorts.push(port);
      return port;
    },
    async sendNativeMessage(name, msg) {
      nativeOneShot.push({ name, msg });
      if (msg.cmd === 'ping') return { type: 'pong', version: '1.0.0', ytdlp: '2026.11.20', ...pongExtra };
      if (msg.cmd === 'formats') {
        return {
          type: 'formats', id: 'vid1', formats: [
            { id: '137', height: 1080, fps: 30, vcodec: 'avc1.640028', acodec: 'none', size: 40000000, protocol: 'https' },
            { id: '140', height: 0, vcodec: 'none', acodec: 'mp4a.40.2', abr: 129, size: 3000000, protocol: 'https' },
          ],
        };
      }
      if (msg.cmd === 'pickFolder') return { type: 'picked', path: pickedFolder };
      if (msg.cmd === 'reveal' && /missing/.test(msg.path)) return { type: 'revealed', ok: false, message: 'Файл не найден' };
      return { type: 'revealed', ok: true };
    },
  },
  cookies: {
    // как chrome.cookies.getAll({ url }): cookie, чей домен совпадает с хостом или его родитель
    getAll: async ({ url }) => {
      const host = new URL(url).hostname;
      return COOKIE_JAR.filter((c) => { const d = c.domain.replace(/^\./, ''); return host === d || host.endsWith(`.${d}`); });
    },
  },
  webRequest: {
    onSendHeaders: { addListener: (cb) => (listeners.sendHeaders = cb) },
    onResponseStarted: { addListener: (cb) => (listeners.response = cb) },
    onErrorOccurred: { addListener() {} },
  },
  action: {
    setBadgeBackgroundColor: async () => {},
    setBadgeText: async () => {},
    setIcon: async () => {},
  },
  declarativeNetRequest: { updateSessionRules: async () => {} },
  offscreen: {
    createDocument: async () => {},
    closeDocument: async () => {},
  },
  downloads: {
    async download(opts) {
      downloads.push(opts);
      return downloadSeq++;
    },
    search: async () => [],
    cancel: async () => {},
    show() {},
    onChanged: { addListener() {} },
  },
  notifications: { create: async () => {} },
  contextMenus: { create() {}, onClicked: { addListener() {} } },
};

// fake fetch нужен только для прямого эфира (HLS-манифесты)
const HLS_MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"
https://manifest.googlevideo.com/api/manifest/hls_playlist/id/live1/itag/136/index.m3u8?x=1
`;
const HLS_MEDIA = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:10
#EXTINF:4.0,
https://rr1---sn-x.googlevideo.com/videoplayback/id/live1/itag/136/sq/10/seg.ts
#EXTINF:4.0,
https://rr1---sn-x.googlevideo.com/videoplayback/id/live1/itag/136/sq/11/seg.ts
`;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.startsWith('https://music.test/') && u.endsWith('.m3u8')) {
    const body = '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nseg0.ts\n#EXTINF:10,\nseg1.ts\n#EXT-X-ENDLIST\n';
    return new Response(body, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  }
  if (u.startsWith('https://spa.test/') || u.startsWith('https://music.test/')) {
    const type = u.endsWith('.mp3') ? 'audio/mpeg' : 'video/mp4';
    return new Response(null, { status: 200, headers: { 'content-type': type, 'content-length': '5000000' } });
  }
  if (u.includes('hls_variant') || u.includes('hls_playlist')) {
    return new Response(u.includes('/index.m3u8') ? HLS_MEDIA : HLS_MASTER, {
      status: 200,
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    });
  }
  return realFetch(url, init);
};

const bg = await import('../background.js');

// ---------------------------------------------------------------- помощники

function dispatch(msg, sender = {}) {
  return new Promise((resolve, reject) => {
    const ret = listeners.message(msg, sender, (r) => {
      if (r && r.ok === false) reject(new Error(r.error));
      else resolve(r);
    });
    if (ret === false) reject(new Error('обработчик не принял сообщение'));
  });
}

const tick = () => new Promise((r) => setTimeout(r, 60));

const PLAYER = {
  videoDetails: {
    videoId: 'vid1',
    title: 'Тестовый ролик',
    author: 'Автор',
    lengthSeconds: '212',
    isLive: false,
    thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/vid1/hq.jpg', width: 480, height: 360 }] },
  },
  streamingData: {
    formats: [
      { itag: 18, mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', bitrate: 500000, width: 640, height: 360, contentLength: '5000000', qualityLabel: '360p', audioQuality: 'AUDIO_QUALITY_LOW', url: 'https://rr1---sn-x.googlevideo.com/videoplayback?id=vid1&itag=18&n=ok' },
      { itag: 22, mimeType: 'video/mp4; codecs="avc1.64001F, mp4a.40.2"', bitrate: 1500000, width: 1280, height: 720, contentLength: '15000000', qualityLabel: '720p', audioQuality: 'AUDIO_QUALITY_MEDIUM' },
    ],
    adaptiveFormats: [
      { itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"', bitrate: 4000000, width: 1920, height: 1080, fps: 30, contentLength: '40000000', qualityLabel: '1080p' },
      { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, contentLength: '3000000', audioQuality: 'AUDIO_QUALITY_MEDIUM' },
    ],
  },
};

const WATCH_URL = 'https://www.youtube.com/watch?v=vid1';
const GOOGLEVIDEO =
  'https://rr3---sn-abc.googlevideo.com/videoplayback?expire=1&id=vid1&itag=137&mime=video%2Fmp4&clen=40000000&range=0-1048575&rn=4&rbuf=0&n=ok&sig=SIGN';

// ---------------------------------------------------------------- тесты

test('ytPlayer: варианты из данных плеера появляются в состоянии вкладки', async () => {
  await dispatch({ cmd: 'ytPlayer', data: PLAYER }, { tab: { id: 5 }, url: WATCH_URL });
  const { state } = await dispatch({ cmd: 'getState', tabId: 5 });

  assert.equal(state.tab.title, 'Тестовый ролик');
  const items = state.items.filter((i) => i.kind === 'yt');
  assert.equal(items.length, 4, 'три качества видео + звук');
  assert.equal(items.every((i) => i.group === 'yt:vid1'), true);

  const v720 = items.find((i) => i.itag === 22);
  assert.equal(v720.needsPlay, true);
  assert.equal(v720.label, '720p');

  const v1080 = items.find((i) => i.itag === 137);
  assert.equal(v1080.needsPlay, true, 'до перехвата ссылки качество недоступно');
  assert.equal(v1080.audioItag, 0, 'аудиодорожка ещё не перехвачена');

  // 18 — progressive: звук внутри файла
  const v360 = items.find((i) => i.itag === 18);
  assert.equal(v360.muxed, true);
  assert.equal(v360.needsPlay, false);

  const audio = items.find((i) => i.mediaType === 'audio');
  assert.match(audio.label, /^аудио/);
});

test('webRequest: перехваченная ссылка googlevideo делает качество доступным', async () => {
  listeners.sendHeaders({
    tabId: 5,
    requestId: 'req-1',
    url: GOOGLEVIDEO,
    requestHeaders: [{ name: 'Referer', value: WATCH_URL }, { name: 'Origin', value: 'https://www.youtube.com' }],
  });
  listeners.response({
    tabId: 5,
    requestId: 'req-1',
    url: GOOGLEVIDEO,
    statusCode: 206,
    type: 'media',
    documentUrl: WATCH_URL,
    responseHeaders: [
      { name: 'content-type', value: 'video/mp4' },
      { name: 'content-range', value: 'bytes 0-1048575/40000000' },
    ],
  });
  // плеер параллельно запрашивает и звуковую дорожку
  listeners.response({
    tabId: 5,
    requestId: 'req-2',
    url: GOOGLEVIDEO.replace('itag=137', 'itag=140').replace('mime=video%2Fmp4', 'mime=audio%2Fmp4').replace('clen=40000000', 'clen=3000000'),
    statusCode: 206,
    type: 'media',
    documentUrl: WATCH_URL,
    responseHeaders: [{ name: 'content-type', value: 'audio/mp4' }],
  });
  await tick();

  const { state } = await dispatch({ cmd: 'getState', tabId: 5 });
  const v1080 = state.items.find((i) => i.itag === 137);
  assert.equal(v1080.needsPlay, false);
  assert.equal(v1080.size, 40000000);
  assert.match(v1080.url, /^https:\/\/rr3---sn-abc\.googlevideo\.com\/videoplayback\?/);
  assert.doesNotMatch(v1080.url, /range=|rn=|rbuf=/);
  assert.match(v1080.url, /n=ok/);
  assert.equal(v1080.audioItag, 140, 'звук из перехвата подставляется в видео');
  assert.match(v1080.audioUrl, /itag=140/);
  // YouTube-ссылки не должны попадать в список как «прямые файлы»
  assert.equal(state.items.some((i) => i.kind === 'direct'), false);
});

test('download: YouTube-вариант уходит в offscreen как задача kind=yt', async () => {
  const { state } = await dispatch({ cmd: 'getState', tabId: 5 });
  const v1080 = state.items.find((i) => i.itag === 137);
  const r = await dispatch({ cmd: 'download', tabId: 5, itemId: v1080.id });
  assert.equal(r.job.kind, 'yt');
  assert.equal(r.job.status, 'running');

  const start = sent.find((m) => m.target === 'offscreen' && m.cmd === 'start');
  assert.ok(start, 'offscreen получил задачу');
  assert.equal(start.spec.kind, 'yt');
  assert.equal(start.spec.size, 40000000);
  assert.equal(start.spec.mime, 'video/mp4');
  assert.equal(start.spec.audioSize, 3000000);
  assert.match(start.spec.audioUrl, /itag=140|^https:/);
});

test('download: качество без перехваченной ссылки объясняет, что делать', async () => {
  const { state } = await dispatch({ cmd: 'getState', tabId: 5 });
  const v720 = state.items.find((i) => i.itag === 22);
  await assert.rejects(() => dispatch({ cmd: 'download', tabId: 5, itemId: v720.id }), /Включите это качество/);
});

test('прямой эфир: hlsManifestUrl становится HLS-вариантом для записи', async () => {
  await dispatch({
    cmd: 'ytPlayer',
    data: {
      videoDetails: { videoId: 'live1', title: 'Прямой эфир', isLive: true },
      streamingData: { hlsManifestUrl: 'https://manifest.googlevideo.com/api/manifest/hls_variant/id/live1/x' },
    },
  }, { tab: { id: 7 }, url: 'https://www.youtube.com/watch?v=live1' });
  await tick();

  const { state } = await dispatch({ cmd: 'getState', tabId: 7 });
  const hls = state.items.filter((i) => i.kind === 'hls');
  assert.ok(hls.length >= 1, 'HLS-вариант появился');
  assert.equal(hls[0].live, true);
  assert.equal(hls[0].source, 'yt');
  assert.ok(hls[0].height === 720 || hls[0].bandwidth > 0);

  // старый помощник эфир не пишет: пробуем записать сами, а ошибка подсказывает про помощник
  const r = await dispatch({ cmd: 'download', tabId: 7, itemId: hls[0].id });
  assert.equal(r.job.kind, 'hls');
  assert.equal(r.job.live, true);
  await dispatch({ cmd: 'jobFailed', jobId: r.job.id, error: 'Не удалось скачать ни одного сегмента эфира' });
  const job = (await dispatch({ cmd: 'getState', tabId: 7 })).state.jobs.find((j) => j.id === r.job.id);
  assert.match(job.error, /ни одного сегмента.*помощник yt-dlp.*SaveItLocal-Setup\.exe/);
});

test('эфир YouTube записывает помощник через yt-dlp, «Стоп» заканчивает запись', async () => {
  pongExtra = { features: ['pause', 'live'] };
  try {
    await dispatch({
      cmd: 'ytPlayer',
      data: {
        videoDetails: { videoId: 'live3', title: 'Эфир из Грузии', isLive: true },
        streamingData: { hlsManifestUrl: 'https://manifest.googlevideo.com/api/manifest/hls_variant/id/live3/x' },
      },
    }, { tab: { id: 11 }, url: 'https://www.youtube.com/watch?v=live3' });
    await tick();
    const { state } = await dispatch({ cmd: 'getState', tabId: 11 });
    const item = state.items.find((i) => i.kind === 'hls' && i.live);
    assert.equal(item.ytVideoId, 'live3');

    const r = await dispatch({ cmd: 'download', tabId: 11, itemId: item.id });
    assert.equal(r.job.kind, 'ytdlp');
    assert.equal(r.job.live, true);
    assert.equal(r.job.status, 'running', 'эфир очереди не ждёт');
    assert.equal(r.job.title, 'Эфир из Грузии');
    const port = nativePorts.at(-1);
    const req = port.posted[0];
    assert.equal(req.cmd, 'download');
    assert.equal(req.url, 'https://www.youtube.com/watch?v=live3');
    assert.equal(req.live, true);
    assert.equal(req.format.height, 720);
    assert.ok(req.cookies.some((c) => c.name === 'SAPISID'), 'cookie YouTube уходят yt-dlp');

    port.emit({ type: 'progress', phase: 'live', bytes: 5000, elapsed: 12 });
    let job = (await dispatch({ cmd: 'getState', tabId: 11 })).state.jobs.find((j) => j.id === r.job.id);
    assert.equal(job.status, 'running');
    assert.equal(job.progress.live, true);
    assert.equal(job.progress.duration, 12);
    assert.equal(job.progress.bytes, 5000);
    assert.equal(job.canPause, false, 'эфир на паузу не ставится');

    await dispatch({ cmd: 'stopLive', jobId: r.job.id });
    assert.deepEqual(port.posted.at(-1), { cmd: 'stop' });
    assert.equal(port.disconnected, false, 'соединение ждёт итога: помощник собирает MP4');

    port.emit({ type: 'progress', phase: 'mux', bytes: 5000, total: 5000 });
    job = (await dispatch({ cmd: 'getState', tabId: 11 })).state.jobs.find((j) => j.id === r.job.id);
    assert.equal(job.status, 'muxing');
    port.emit({ type: 'done', path: 'C:\\Users\\u\\Downloads\\Эфир из Грузии [live3].mp4', winPath: 'C:\\x.mp4', size: 5000 });
    job = (await dispatch({ cmd: 'getState', tabId: 11 })).state.jobs.find((j) => j.id === r.job.id);
    assert.equal(job.status, 'done');
    assert.deepEqual(job.files, [{ ext: 'mp4', size: 5000 }]);
  } finally {
    pongExtra = {};
  }
});

test('эфир без HLS-манифеста честно помечается как недоступный', async () => {
  await dispatch({
    cmd: 'ytPlayer',
    data: {
      videoDetails: { videoId: 'live2', title: 'SABR-эфир', isLive: true },
      streamingData: { formats: [], adaptiveFormats: [] },
    },
  }, { tab: { id: 9 }, url: 'https://www.youtube.com/watch?v=live2' });

  const { state } = await dispatch({ cmd: 'getState', tabId: 9 });
  const item = state.items.find((i) => i.kind === 'yt');
  assert.ok(item, 'есть элемент-заглушка');
  assert.equal(item.needsPlay, true);
  assert.match(item.note, /SABR/);
});

test('настоящие ссылки googlevideo (id=o-…) привязываются к ролику, реклама — нет', async () => {
  const TAB = 11;
  const watch = 'https://www.youtube.com/watch?v=real1';
  let rq = 100;
  const hit = (q) => listeners.response({
    tabId: TAB,
    requestId: `r${rq++}`,
    url: `https://rr5---sn-q.googlevideo.com/videoplayback?expire=9&${q}&range=0-65535&rn=1&sig=S&n=ok`,
    statusCode: 206,
    type: 'xmlhttprequest',
    documentUrl: watch,
    responseHeaders: [{ name: 'content-type', value: 'video/mp4' }],
  });

  // плеер начал качать раньше, чем пришли его данные: дорожки ждут привязки
  hit('id=o-AAAAAA&itag=137&mime=video%2Fmp4&clen=40000000&dur=212.300');
  // реклама перед роликом с теми же itag, но другим размером и длительностью
  hit('id=o-ADVERT&itag=140&mime=audio%2Fmp4&clen=250000&dur=15.000');
  hit('id=o-ADVERT&itag=137&mime=video%2Fmp4&clen=900000&dur=15.000');
  await tick();

  const player = structuredClone(PLAYER);
  player.videoDetails.videoId = 'real1';
  for (const f of player.streamingData.formats) delete f.url;
  await dispatch({ cmd: 'ytPlayer', data: player }, { tab: { id: TAB }, url: watch });

  let { state } = await dispatch({ cmd: 'getState', tabId: TAB });
  const v1080 = state.items.find((i) => i.itag === 137);
  assert.equal(v1080.needsPlay, true, 'видео привязано, но звука ещё нет');
  assert.match(v1080.url, /id=o-AAAAAA/, 'отложенная ссылка привязана по clen');
  assert.doesNotMatch(v1080.url, /o-ADVERT/);

  // звук ролика: id уже известен, clen можно и не проверять
  hit('id=o-AAAAAA&itag=140&mime=audio%2Fmp4&clen=3000000&dur=212.300');
  await tick();
  ({ state } = await dispatch({ cmd: 'getState', tabId: TAB }));
  const ready = state.items.find((i) => i.itag === 137);
  assert.equal(ready.needsPlay, false);
  assert.equal(ready.audioItag, 140);
  assert.match(ready.audioUrl, /id=o-AAAAAA/);
  assert.equal(state.items.some((i) => /o-ADVERT/.test(i.url || '') || /o-ADVERT/.test(i.audioUrl || '')), false);
});

test('ytPlayer не со страницы YouTube игнорируется', async () => {
  await dispatch({ cmd: 'ytPlayer', data: PLAYER }, { tab: { id: 13 }, url: 'https://evil.example/' });
  const { state } = await dispatch({ cmd: 'getState', tabId: 13 });
  assert.equal(state.items.length, 0);
});

test('SABR: адаптивные качества честно помечены, 360p доступен', async () => {
  const TAB = 15;
  const player = structuredClone(PLAYER);
  player.videoDetails.videoId = 'sabr1';
  player.streamingData.sabr = true; // так yt-page.js сообщает, что у адаптивных форматов нет ссылок
  await dispatch({ cmd: 'ytPlayer', data: player }, { tab: { id: TAB }, url: 'https://www.youtube.com/watch?v=sabr1' });

  const { state } = await dispatch({ cmd: 'getState', tabId: TAB });
  const v1080 = state.items.find((i) => i.itag === 137);
  assert.equal(v1080.needsPlay, true);
  assert.match(v1080.note, /SABR/);
  assert.doesNotMatch(v1080.note, /Включите/, 'не советуем переключать качество — это не поможет');
  const v360 = state.items.find((i) => i.itag === 18);
  assert.equal(v360.needsPlay, false);
  assert.equal(v360.note, '');
});

// ---------------------------------------------------------------- yt-dlp (Native Messaging)

test('yt-dlp: статус хоста приходит в состояние попапа', async () => {
  await dispatch({ cmd: 'getState', tabId: 5 });
  await tick();
  const { state } = await dispatch({ cmd: 'getState', tabId: 5 });
  assert.deepEqual(state.ytdlp, { ok: true, version: '2026.11.20', error: '' });
  assert.ok(nativeOneShot.some((x) => x.name === 'com.saveitlocal.ytdlp' && x.msg.cmd === 'ping'));
});

test('yt-dlp: ссылка, cookie и настройки уходят хосту, прогресс и итог — в задачу', async () => {
  const r = await dispatch({ cmd: 'ytdlp', tabId: 5, videoId: 'vid1', audioOnly: false });
  assert.equal(r.job.kind, 'ytdlp');
  assert.equal(r.job.status, 'running');
  assert.equal(r.job.title, 'Тестовый ролик');

  const port = nativePorts.at(-1);
  assert.equal(port.name, 'com.saveitlocal.ytdlp');
  const req = port.posted[0];
  assert.equal(req.cmd, 'download');
  assert.equal(req.url, 'https://www.youtube.com/watch?v=vid1');
  assert.equal(req.audioOnly, false);
  assert.deepEqual(req.cookies.map((c) => c.name).sort(), ['PREF', 'SAPISID']);
  assert.equal(req.cookies.find((c) => c.name === 'PREF').hostOnly, true);
  assert.equal(req.concurrency, 6);

  port.emit({ type: 'progress', phase: 'download', bytes: 1000, total: 4000, speed: 10 });
  let job = (await dispatch({ cmd: 'getState', tabId: 5 })).state.jobs.find((j) => j.id === r.job.id);
  assert.equal(job.status, 'running');
  assert.equal(job.progress.bytes, 1000);
  assert.equal(job.progress.estBytes, 4000);

  port.emit({ type: 'progress', phase: 'mux', bytes: 4000, total: 4000 });
  job = (await dispatch({ cmd: 'getState', tabId: 5 })).state.jobs.find((j) => j.id === r.job.id);
  assert.equal(job.status, 'muxing');

  port.emit({ type: 'done', path: '/mnt/c/Users/u/Downloads/SaveItLocal/Ролик [vid1].mp4', winPath: 'C:\\x.mp4', size: 4321 });
  job = (await dispatch({ cmd: 'getState', tabId: 5 })).state.jobs.find((j) => j.id === r.job.id);
  assert.equal(job.status, 'done');
  assert.deepEqual(job.files, [{ ext: 'mp4', size: 4321 }]);
  assert.equal(port.disconnected, true, 'соединение с хостом закрыто');

  // «Показать в папке» просит хост открыть Проводник на этом файле
  await dispatch({ cmd: 'showFile', jobId: r.job.id });
  const reveal = nativeOneShot.at(-1);
  assert.equal(reveal.msg.cmd, 'reveal');
  assert.match(reveal.msg.path, /Ролик \[vid1\]\.mp4$/);
});

test('yt-dlp: хост не установлен — понятная ошибка', async () => {
  const r = await dispatch({ cmd: 'ytdlp', tabId: 5, videoId: 'vid1', audioOnly: true });
  nativePorts.at(-1).drop('Specified native messaging host not found.');
  const job = (await dispatch({ cmd: 'getState', tabId: 5 })).state.jobs.find((j) => j.id === r.job.id);
  assert.equal(job.status, 'error');
  assert.match(job.error, /SaveItLocal-Setup\.exe/);
});

test('yt-dlp: отмена останавливает хост', async () => {
  const r = await dispatch({ cmd: 'ytdlp', tabId: 5, videoId: 'vid1' });
  const port = nativePorts.at(-1);
  await dispatch({ cmd: 'cancel', jobId: r.job.id });
  assert.deepEqual(port.posted.at(-1), { cmd: 'cancel' });
  assert.equal(port.disconnected, true);
  port.drop(); // хост закрылся после отмены — это не ошибка
  const job = (await dispatch({ cmd: 'getState', tabId: 5 })).state.jobs.find((j) => j.id === r.job.id);
  assert.equal(job.status, 'cancelled');
});

test('yt-dlp: некорректный id ролика отклоняется', async () => {
  await assert.rejects(() => dispatch({ cmd: 'ytdlp', tabId: 5, videoId: '../../etc' }), /ролик/);
});

test('yt-dlp: список форматов запрашивается в фоне и попадает в попап', async () => {
  await dispatch({ cmd: 'getState', tabId: 5 });
  await tick();
  const { state } = await dispatch({ cmd: 'getState', tabId: 5 });
  const f = state.ytFormats.vid1;
  assert.equal(f.status, 'ok');
  assert.deepEqual(f.list.map((x) => x.id), ['137', '140']);
  const req = nativeOneShot.find((x) => x.msg.cmd === 'formats');
  assert.equal(req.msg.url, 'https://www.youtube.com/watch?v=vid1');
  assert.ok(req.msg.cookies.length > 0, 'cookie нужны, иначе YouTube требует подтвердить, что вы не бот');

  // повторное открытие попапа не запускает yt-dlp снова — список закэширован
  const count = nativeOneShot.filter((x) => x.msg.cmd === 'formats').length;
  await dispatch({ cmd: 'getState', tabId: 5 });
  await tick();
  assert.equal(nativeOneShot.filter((x) => x.msg.cmd === 'formats').length, count);
});

test('yt-dlp: выбранный формат уходит хосту только известными полями', async () => {
  const r = await dispatch({
    cmd: 'ytdlp', tabId: 5, videoId: 'vid1', audioOnly: false,
    format: { id: '137', height: 1080, fps: 30, vcodec: 'h264', muxed: false, evil: '--exec rm' },
  });
  assert.equal(r.job.label, 'yt-dlp · 1080p · H.264');
  const req = nativePorts.at(-1).posted[0];
  assert.deepEqual(req.format, { id: '137', height: 1080, fps: 30, vcodec: 'h264', acodec: '', lang: '', muxed: false });
  await dispatch({ cmd: 'cancel', jobId: r.job.id });

  const a = await dispatch({ cmd: 'ytdlp', tabId: 5, videoId: 'vid1', audioOnly: true, format: { id: '251', acodec: 'opus' } });
  assert.equal(a.job.label, 'yt-dlp · звук · Opus');
  await dispatch({ cmd: 'cancel', jobId: a.job.id });
});

test('папка для yt-dlp: выбор через хост сохраняется и уходит в загрузку', async () => {
  const r = await dispatch({ cmd: 'pickFolder' });
  assert.equal(r.path, 'C:\\Видео\\YouTube');
  assert.equal(r.settings.ytdlpDir, 'C:\\Видео\\YouTube');
  const req = nativeOneShot.at(-1).msg;
  assert.equal(req.cmd, 'pickFolder');
  assert.equal(req.subfolder, 'SaveItLocal', 'диалог открывается в папке по умолчанию');

  const job = (await dispatch({ cmd: 'ytdlp', tabId: 5, videoId: 'vid1' })).job;
  assert.equal(nativePorts.at(-1).posted[0].outDir, 'C:\\Видео\\YouTube');
  await dispatch({ cmd: 'cancel', jobId: job.id });

  // «Отмена» в диалоге не сбрасывает уже выбранную папку
  pickedFolder = '';
  const c = await dispatch({ cmd: 'pickFolder' });
  assert.equal(c.path, '');
  assert.equal(c.settings.ytdlpDir, 'C:\\Видео\\YouTube');

  // «Сбросить» — снова «Загрузки» + подпапка
  const reset = await dispatch({ cmd: 'saveSettings', settings: { ...c.settings, ytdlpDir: '' } });
  assert.equal(reset.settings.ytdlpDir, '');
  const job2 = (await dispatch({ cmd: 'ytdlp', tabId: 5, videoId: 'vid1' })).job;
  assert.equal(nativePorts.at(-1).posted[0].outDir, '');
  await dispatch({ cmd: 'cancel', jobId: job2.id });
});

test('«Показать в папке»: ошибка хоста доходит до попапа', async () => {
  const r = await dispatch({ cmd: 'ytdlp', tabId: 5, videoId: 'vid1' });
  nativePorts.at(-1).emit({ type: 'done', path: '/mnt/c/Users/u/Downloads/missing [vid1].mp4', size: 1 });
  await assert.rejects(() => dispatch({ cmd: 'showFile', jobId: r.job.id }), /Файл не найден/);
});

test('на странице YouTube посторонние медиа не появляются, а старый мусор убирается', async () => {
  const TAB = 21;
  const watch = 'https://www.youtube.com/watch?v=page1';
  const media = (url, mime) => listeners.response({
    tabId: TAB, requestId: `m-${url}`, url, statusCode: 200, type: 'media', documentUrl: watch,
    responseHeaders: [{ name: 'content-type', value: mime }, { name: 'content-length', value: '9000000' }],
  });
  // служебный запрос googlevideo, который не является дорожкой плеера
  media('https://rr1---sn-x.googlevideo.com/videoplayback/id/abc/itag/18/source/youtube/file.mp4', 'video/mp4');
  // рекламный ролик с другого CDN и <video> со страницы
  media('https://s0.2mdn.net/ads/video/ad.mp4', 'video/mp4');
  await dispatch({ cmd: 'pageMedia', media: [{ url: 'https://cdn.example/preview.mp4' }], isTop: true },
    { tab: { id: TAB }, url: watch });
  await tick();
  let { state } = await dispatch({ cmd: 'getState', tabId: TAB });
  assert.equal(state.items.length, 0, JSON.stringify(state.items.map((i) => i.url)));

  // плееры YouTube на чужих сайтах тоже не дают «прямых файлов» googlevideo
  listeners.response({
    tabId: 22, requestId: 'emb', url: 'https://rr1---sn-x.googlevideo.com/videoplayback?sabr=1&ump=1', statusCode: 200,
    type: 'xmlhttprequest', documentUrl: 'https://blog.example/post',
    responseHeaders: [{ name: 'content-type', value: 'video/mp4' }],
  });
  await tick();
  ({ state } = await dispatch({ cmd: 'getState', tabId: 22 }));
  assert.equal(state.items.length, 0);

  // данные плеера убирают «прямые файлы», попавшие раньше (например, до этого исправления)
  const t = (await dispatch({ cmd: 'getState', tabId: 5 })).state;
  assert.ok(t.items.length > 0);
  await dispatch({ cmd: 'pageMedia', media: [{ url: 'https://cdn.example/other.mp4' }], isTop: true },
    { tab: { id: 23 }, url: 'https://site.example/' });
  // фон сначала пробует узнать размер файла запросом — ждём, пока элемент появится
  let before = 0;
  for (let i = 0; i < 50 && !before; i++) {
    await tick();
    before = (await dispatch({ cmd: 'getState', tabId: 23 })).state.items.length;
  }
  assert.equal(before, 1, 'на обычном сайте прямой файл появляется как раньше');
  await dispatch({ cmd: 'ytPlayer', data: PLAYER }, { tab: { id: 23 }, url: 'https://www.youtube.com/watch?v=vid1' });
  ({ state } = await dispatch({ cmd: 'getState', tabId: 23 }));
  assert.equal(state.items.some((i) => i.kind === 'direct'), false);
  assert.ok(state.items.some((i) => i.kind === 'yt'));
});

test('другие сайты: форматы yt-dlp для страницы и MP4 через yt-dlp для найденного потока', async () => {
  const TAB = 31;
  const page = 'https://rutube.ru/video/443aaa3bbcac9de9a6d15f1ceae50153/';
  // предыдущий тест имитировал «помощник не установлен» — перепроверяем
  await dispatch({ cmd: 'ytdlpCheck' });
  COOKIE_JAR.push({ domain: '.rutube.ru', name: 'rt_session', value: 'r1', path: '/', secure: true, httpOnly: true, hostOnly: false });
  await listeners.updated(TAB, { status: 'complete' }, { url: page, title: 'Мстители: Финал' });

  // плеер грузит HLS — расширение находит поток
  const master = 'https://river-1.rutube.ru/hls_variant/master.m3u8';
  listeners.response({
    tabId: TAB, requestId: 'rt1', url: master, statusCode: 200, type: 'xmlhttprequest', documentUrl: page,
    responseHeaders: [{ name: 'content-type', value: 'application/vnd.apple.mpegurl' }],
  });
  for (let i = 0; i < 30 && !(await dispatch({ cmd: 'getState', tabId: TAB })).state.items.length; i++) await tick();

  // открыли попап: фон спросил у yt-dlp форматы для адреса страницы
  await dispatch({ cmd: 'getState', tabId: TAB });
  await tick();
  const { state } = await dispatch({ cmd: 'getState', tabId: TAB });
  assert.equal(state.pageFormats?.status, 'ok');
  const req = nativeOneShot.filter((x) => x.msg.cmd === 'formats').at(-1).msg;
  assert.equal(req.url, page);
  assert.equal(req.referer, page);
  assert.deepEqual(req.cookies.map((c) => c.name), ['rt_session'], 'только cookie этого сайта');

  // «Скачать» в карточке yt-dlp: адрес страницы, Referer и выбранное разрешение
  const r = await dispatch({ cmd: 'ytdlpUrl', tabId: TAB, source: 'page', format: { height: 1080 } });
  let posted = nativePorts.at(-1).posted[0];
  assert.equal(posted.url, page);
  assert.equal(posted.referer, page);
  assert.equal(posted.format.height, 1080);
  assert.equal(posted.title, '', 'название файла даёт сам yt-dlp');
  assert.equal(r.job.title, 'Мстители_ Финал');
  await dispatch({ cmd: 'cancel', jobId: r.job.id });

  // «MP4 через yt-dlp» у найденного потока: ссылка на мастер-плейлист и название страницы
  const item = state.items.find((i) => i.kind === 'hls');
  const r2 = await dispatch({ cmd: 'ytdlpUrl', tabId: TAB, source: 'item', itemId: item.id, format: { height: item.height } });
  posted = nativePorts.at(-1).posted[0];
  assert.equal(posted.url, master);
  assert.equal(posted.referer, page);
  assert.equal(posted.title, 'Мстители: Финал');
  await dispatch({ cmd: 'cancel', jobId: r2.job.id });

  await assert.rejects(() => dispatch({ cmd: 'ytdlpUrl', tabId: TAB, source: 'item', itemId: 'nope' }), /больше не доступно/);
});

// ---------------------------------------------------------------- сайты с клиентским рендерингом (SPA)

const SPA = 'https://spa.test';

async function spaOpen(tabId, url, title) {
  await listeners.updated(tabId, { status: 'loading', url }, { url, title });
  await listeners.updated(tabId, { status: 'complete' }, { url, title });
}

function spaMedia(tabId, tabUrl, pageUrl, files, thumb = '') {
  return dispatch({
    cmd: 'pageMedia', media: files.map((f) => ({ url: `${SPA}/v/${f}` })), isTop: true, thumb, title: '', pageUrl,
  }, { tab: { id: tabId, url: tabUrl }, url: pageUrl });
}

async function spaState(tabId) {
  await tick();
  const { state } = await dispatch({ cmd: 'getState', tabId });
  return { urls: state.items.map((i) => i.url.replace(`${SPA}/v/`, '')).sort(), tab: state.tab };
}

/** Выполнить fn так, будто прошло ms миллисекунд с момента находки видео. */
async function later(ms, fn) {
  const realNow = Date.now;
  Date.now = () => realNow() + ms;
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

test('SPA: переход без перезагрузки убирает видео прежней страницы и просит искать заново', async () => {
  const TAB = 31;
  await spaOpen(TAB, `${SPA}/watch/1`, 'Видео 1');
  await spaMedia(TAB, `${SPA}/watch/1`, `${SPA}/watch/1`, ['1.mp4'], `${SPA}/1.jpg`);
  assert.deepEqual((await spaState(TAB)).urls, ['1.mp4']);

  await later(10000, async () => {
    tabMessages.length = 0;
    // history.pushState: браузер сообщает новый адрес без status: 'loading'
    await listeners.updated(TAB, { url: `${SPA}/watch/2` }, { url: `${SPA}/watch/2`, title: 'Видео 1' });
    let st = await spaState(TAB);
    assert.deepEqual(st.urls, [], 'видео прежней страницы убрано');
    assert.equal(st.tab.url, `${SPA}/watch/2`);
    assert.equal(st.tab.thumb, '', 'обложка прежней страницы не показывается');
    assert.deepEqual(tabMessages, [{ tabId: TAB, msg: { cmd: 'saveitlocal:rescan' } }]);

    await listeners.updated(TAB, { title: 'Видео 2' }, { url: `${SPA}/watch/2`, title: 'Видео 2' });
    await spaMedia(TAB, `${SPA}/watch/2`, `${SPA}/watch/2`, ['2.mp4'], `${SPA}/2.jpg`);
    st = await spaState(TAB);
    assert.deepEqual(st.urls, ['2.mp4']);
    assert.equal(st.tab.title, 'Видео 2');
    assert.equal(st.tab.thumb, `${SPA}/2.jpg`);
  });
});

test('SPA: видео, найденное за мгновение до смены адреса, относится к новой странице', async () => {
  const TAB = 32;
  await spaOpen(TAB, `${SPA}/feed`, 'Лента');
  await spaMedia(TAB, `${SPA}/feed`, `${SPA}/feed`, ['feed.mp4']);
  await later(10000, async () => {
    // сайт сначала загрузил видео нового маршрута, а потом вызвал pushState
    await spaMedia(TAB, `${SPA}/feed`, `${SPA}/feed`, ['next.mp4']);
    await listeners.updated(TAB, { url: `${SPA}/watch/9` }, { url: `${SPA}/watch/9` });
    assert.deepEqual((await spaState(TAB)).urls, ['next.mp4']);
  });
});

test('SPA: обычный якорь страницу не меняет, маршрут в хэше меняет', async () => {
  const TAB = 33;
  await spaOpen(TAB, `${SPA}/app`, 'Приложение');
  await spaMedia(TAB, `${SPA}/app`, `${SPA}/app`, ['a.mp4']);
  await later(10000, async () => {
    await listeners.updated(TAB, { url: `${SPA}/app#comments` }, { url: `${SPA}/app#comments` });
    assert.deepEqual((await spaState(TAB)).urls, ['a.mp4'], '#comments — та же страница');
    await listeners.updated(TAB, { url: `${SPA}/app#/video/5` }, { url: `${SPA}/app#/video/5` });
    assert.deepEqual((await spaState(TAB)).urls, [], '#/video/5 — другой маршрут');
  });
});

test('SPA: скрипт страницы замечает переход раньше браузера; запоздавшее сообщение старой страницы не в счёт', async () => {
  const TAB = 34;
  await spaOpen(TAB, `${SPA}/watch/1`, 'Видео 1');
  await spaMedia(TAB, `${SPA}/watch/1`, `${SPA}/watch/1`, ['1.mp4']);
  await later(10000, async () => {
    await spaMedia(TAB, `${SPA}/watch/3`, `${SPA}/watch/3`, ['3.mp4']);
    let st = await spaState(TAB);
    assert.deepEqual(st.urls, ['3.mp4']);
    assert.equal(st.tab.url, `${SPA}/watch/3`);
    // вкладка уже на /watch/3, а сообщение пришло от /watch/1
    await spaMedia(TAB, `${SPA}/watch/3`, `${SPA}/watch/1`, ['old.mp4']);
    st = await spaState(TAB);
    assert.equal(st.tab.url, `${SPA}/watch/3`, 'адрес вкладки не откатился');
    assert.deepEqual(st.urls, ['3.mp4'], 'видео ушедшей страницы не добавлено');
  });
});

// ---------------------------------------------------------------- музыка

const MUSIC = 'https://music.test';

function playing(tabId, url, track) {
  return dispatch({ cmd: 'nowPlaying', track, pageUrl: url }, { tab: { id: tabId, url }, url, frameId: 0 });
}

test('музыка: трек из Media Session даёт имя файла «Исполнитель - Трек» и теги', async () => {
  const TAB = 41;
  const page = `${MUSIC}/album/1`;
  await spaOpen(TAB, page, 'Музыка');
  await playing(TAB, page, { title: 'Песня', artist: 'Исполнитель', album: 'Альбом', artwork: `${MUSIC}/cover.jpg` });
  await dispatch({ cmd: 'pageMedia', media: [{ url: `${MUSIC}/t/1/index.m3u8` }], isTop: true, thumb: '', title: '', pageUrl: page },
    { tab: { id: TAB, url: page }, url: page });
  await tick();
  const { state } = await dispatch({ cmd: 'getState', tabId: TAB });
  assert.equal(state.tab.track.title, 'Песня');
  assert.equal(state.tab.track.artwork, `${MUSIC}/cover.jpg`);
  const item = state.items.find((i) => i.kind === 'hls');
  assert.equal(item.track.artist, 'Исполнитель');

  sent.length = 0;
  const r = await dispatch({ cmd: 'download', tabId: TAB, itemId: item.id });
  assert.equal(r.job.title, 'Исполнитель - Песня', 'качество к имени трека не добавляется');
  const start = sent.find((m) => m.target === 'offscreen' && m.cmd === 'start');
  assert.deepEqual(start.spec.tags, { title: 'Песня', artist: 'Исполнитель', album: 'Альбом' });
});

test('музыка: заранее подгруженный трек получает своё название, когда начнёт играть; играющий трек переживает переход', async () => {
  const TAB = 42;
  const page = `${MUSIC}/playlist/7`;
  await spaOpen(TAB, page, 'Плейлист');
  await playing(TAB, page, { title: 'Первая', artist: 'Группа' });
  await spaMedia(TAB, page, page, ['first.mp3']);
  await later(60000, async () => {
    // через минуту плеер подгружает следующий трек, а Media Session ещё показывает первый
    await dispatch({ cmd: 'pageMedia', media: [{ url: `${SPA}/v/second.mp3` }], isTop: true, thumb: '', title: '', pageUrl: page },
      { tab: { id: TAB, url: page }, url: page });
    await tick();
    let items = (await dispatch({ cmd: 'getState', tabId: TAB })).state.items;
    assert.equal(items.find((i) => i.url.endsWith('second.mp3')).track, undefined, 'чужое название не присваивается');
    await playing(TAB, page, { title: 'Вторая', artist: 'Группа' });
    items = (await dispatch({ cmd: 'getState', tabId: TAB })).state.items;
    assert.equal(items.find((i) => i.url.endsWith('second.mp3')).track.title, 'Вторая');
    assert.equal(items.find((i) => i.url.endsWith('first.mp3')).track.title, 'Первая');

    downloads.length = 0;
    await dispatch({ cmd: 'download', tabId: TAB, itemId: items.find((i) => i.url.endsWith('second.mp3')).id });
    assert.match(downloads[0].filename, /Группа - Вторая\.mp3$/);
  });
  await later(120000, async () => {
    // пользователь листает сайт, музыка играет: текущий трек остаётся, прежний убирается
    await listeners.updated(TAB, { url: `${MUSIC}/artist/3` }, { url: `${MUSIC}/artist/3` });
    const urls = (await spaState(TAB)).urls;
    assert.deepEqual(urls, ['second.mp3']);
  });
});

test('YouTube Music: трек качается через yt-dlp звуком с тегами, в MP3 по настройке', async () => {
  const TAB = 45;
  const url = 'https://music.youtube.com/watch?v=vidM';
  await dispatch({
    cmd: 'ytPlayer',
    data: { ...PLAYER, videoDetails: { ...PLAYER.videoDetails, videoId: 'vidM', title: 'Трек' } },
  }, { tab: { id: TAB }, url });
  await listeners.updated(TAB, { status: 'complete' }, { url, title: 'Трек - YouTube Music' });
  const { state, settings } = await dispatch({ cmd: 'getState', tabId: TAB });
  assert.equal(state.tab.music, true);
  assert.equal(settings.musicFormat, 'original');

  await dispatch({ cmd: 'saveSettings', settings: { ...settings, musicFormat: 'mp3' } });
  try {
    await dispatch({ cmd: 'ytdlp', tabId: TAB, videoId: 'vidM', audioOnly: true, format: { id: '140', acodec: 'aac' } });
    let req = nativePorts.at(-1).posted[0];
    assert.equal(req.audioOnly, true);
    assert.equal(req.music, true);
    assert.equal(req.audioFormat, 'mp3');

    await dispatch({ cmd: 'ytdlp', tabId: TAB, videoId: 'vidM', audioOnly: false });
    req = nativePorts.at(-1).posted[0];
    assert.equal(req.music, false, 'видео качается как видео');
    assert.equal(req.audioFormat, '');
  } finally {
    await dispatch({ cmd: 'saveSettings', settings: { ...settings, musicFormat: 'original' } });
  }
});
