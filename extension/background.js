// Service worker: обнаружение медиа, состояние вкладок, управление загрузками.
import { parseM3U8 } from './lib/hls.js';
import { parseMpd, listReps } from './lib/dash.js';
import {
  parseYtPlayerResponse, buildYtItems, ytStreamInfo, ytStreamMatch, isYoutubeUrl,
} from './lib/youtube.js';
import {
  extFromUrl, extFromMime, dedupeKey, hostOf, sanitizeFilename, qualityLabel, MEDIA_EXTENSIONS,
} from './lib/util.js';
import { t as tr, setLang, lang } from './lib/i18n.js';

export const DEFAULT_SETTINGS = {
  concurrency: 6, // параллельных запросов сегментов
  maxJobs: 5, // одновременных загрузок; остальные ждут в очереди
  minSizeKB: 200, // игнорировать прямые файлы меньше этого размера
  remux: true, // собирать HLS/DASH в MP4
  saveAs: false, // спрашивать, куда сохранить
  subfolder: 'SaveItLocal', // подпапка в «Загрузках»
  addQuality: true, // добавлять качество к имени файла
  notify: true, // уведомления о завершении
  autoMaxHeight: '0', // лимит качества для кнопки «Скачать» (0 — максимальное)
  preferCodec: 'compat', // compat: H.264 первым; size: AV1/VP9 первым
  ytdlpDir: '', // папка Windows для загрузок через yt-dlp ('' — «Загрузки» + подпапка)
  lang: 'auto', // язык интерфейса: 'auto' — как в браузере, иначе код (en, ru…)
  musicFormat: 'original', // звук через yt-dlp: original — как на сайте (M4A/Opus), mp3 — в MP3
};

const TAB_NONE = chrome.tabs.TAB_ID_NONE; // -1

// ------------------------------------------------------------------ состояние

let state = { tabs: {}, jobs: {}, seq: 1, ruleSeq: 1, rules: {} };

// Сколько роликов YouTube помнить на вкладку (переходы по странице — без перезагрузки)
const YT_KEEP = 4;
let settings = { ...DEFAULT_SETTINGS };
const reqHeaders = new Map(); // requestId -> { referer, origin }

const ready = (async () => {
  const [s, l] = await Promise.all([chrome.storage.session.get('state'), chrome.storage.local.get('settings')]);
  if (s.state) state = { ...state, ...s.state };
  settings = { ...DEFAULT_SETTINGS, ...(l.settings || {}) };
  setLang(settings.lang);
  // Задачи, прерванные перезапуском браузера/офскрина. Ещё не начатые задачи из очереди
  // и yt-dlp на паузе (недокачанное лежит на диске) переживают перезапуск.
  const hasOffscreen = await offscreenExists();
  for (const job of Object.values(state.jobs)) {
    let lost = false;
    if (job.kind === 'ytdlp') {
      // соединение с хостом yt-dlp перезапуск service worker'а не переживает
      lost = ['running', 'muxing'].includes(job.status);
    } else if (job.kind !== 'direct' && !hasOffscreen) {
      // скачанное движком лежало в памяти офскрина
      lost = ['running', 'muxing'].includes(job.status) || (job.started && ['queued', 'paused'].includes(job.status));
    }
    if (lost) {
      job.status = 'error';
      job.error = tr('jobInterrupted');
    }
  }
})();
ready.then(() => schedulePump());

let persistTimer = null;
function persist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => chrome.storage.session.set({ state }).catch(() => {}), 300);
  // любое изменение задач может освободить место в очереди
  schedulePump();
}

/** Новые настройки: язык интерфейса меняется сразу, и у пункта контекстного меню тоже. */
function applySettings(next) {
  const prevLang = lang();
  settings = { ...DEFAULT_SETTINGS, ...(next || {}) };
  schedulePump(); // лимит одновременных загрузок мог вырасти
  if (setLang(settings.lang) !== prevLang) {
    chrome.contextMenus?.update?.('vg-download', { title: tr('ctxDownload') }, () => void chrome.runtime.lastError);
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) applySettings(changes.settings.newValue);
});

function tabState(tabId) {
  let t = state.tabs[tabId];
  if (!t) {
    t = state.tabs[tabId] = {
      url: '', title: '', thumb: '', items: {}, children: [], streamDirs: [], hidden: [], hosts: {}, yt: {}, ytIds: {}, ytPending: [],
    };
  }
  return t;
}

function newId(prefix) {
  return `${prefix}${state.seq++}`;
}

// ------------------------------------------------------------------ бейдж и иконка

const badgeTimers = {};
function updateBadge(tabId) {
  clearTimeout(badgeTimers[tabId]);
  badgeTimers[tabId] = setTimeout(async () => {
    const t = state.tabs[tabId];
    const n = t ? Object.keys(t.items).length : 0;
    try {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#4f46e5' });
      await chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' });
      await chrome.action.setIcon({
        tabId,
        path: n
          ? { 16: 'icons/icon16.png', 32: 'icons/icon32.png' }
          : { 16: 'icons/icon16-grey.png', 32: 'icons/icon32-grey.png' },
      });
    } catch { /* вкладка закрыта */ }
  }, 100);
}

// ------------------------------------------------------------------ подмена Referer/Origin для запросов расширения

/** Запросы расширения (tabId = -1) к хостам страницы получают её Referer/Origin. */
async function applyHeaderRules(tabId, extraUrls = []) {
  const t = state.tabs[tabId];
  if (!t) return;
  const hosts = { ...t.hosts };
  const pageReferer = t.url || '';
  for (const u of extraUrls) {
    const h = hostOf(u);
    if (h && !hosts[h]) hosts[h] = { referer: pageReferer, origin: '' };
  }
  const add = [];
  const remove = [];
  for (const [host, hdr] of Object.entries(hosts)) {
    if (!hdr.referer && !hdr.origin) continue;
    const cur = state.rules[host];
    if (cur && cur.referer === hdr.referer && cur.origin === hdr.origin) continue;
    const id = cur?.id || state.ruleSeq++;
    const requestHeaders = [];
    if (hdr.referer) requestHeaders.push({ header: 'referer', operation: 'set', value: hdr.referer });
    if (hdr.origin) requestHeaders.push({ header: 'origin', operation: 'set', value: hdr.origin });
    remove.push(id);
    add.push({
      id,
      priority: 1,
      action: { type: 'modifyHeaders', requestHeaders },
      condition: { requestDomains: [host], tabIds: [TAB_NONE] },
    });
    state.rules[host] = { id, referer: hdr.referer, origin: hdr.origin };
  }
  if (add.length) {
    try {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: remove, addRules: add });
      persist();
    } catch (e) {
      console.warn('DNR', e);
    }
  }
}

// ------------------------------------------------------------------ перехват сетевых запросов

const SEGMENT_RE = /(\/|[-_.])(seg|segment|chunk|frag|fragment|part)[-_]?\d+|\/init[-_.]|[-_]init\.|\.(ts|m4s|m4f|cmfv|cmfa|aac|vtt|webvtt)$|\/(\d+)\.(mp4|m4v|m4a|webm)$|\/range\/\d+-\d+/i;
const IGNORED_MIME = /^(video\/(mp2t|iso\.segment|vnd\.dlna\.mpeg-tts)|audio\/(mpegurl|x-mpegurl))$/i;

function classify(url, mime) {
  const ext = extFromUrl(url);
  if (/mpegurl/i.test(mime) || ext === 'm3u8') return 'hls';
  if (/dash\+xml/i.test(mime) || ext === 'mpd') return 'dash';
  if (IGNORED_MIME.test(mime)) return null;
  if (/^(video|audio)\//i.test(mime)) return 'direct';
  if (MEDIA_EXTENSIONS[ext] && (!mime || /octet-stream|binary|force-download|application\/(mp4|x-flv)/i.test(mime))) return 'direct';
  return null;
}

chrome.webRequest.onSendHeaders.addListener(
  (d) => {
    if (d.tabId < 0) return;
    const h = {};
    for (const { name, value } of d.requestHeaders || []) {
      const n = name.toLowerCase();
      if (n === 'referer' || n === 'origin') h[n] = value;
    }
    reqHeaders.set(d.requestId, h);
    if (reqHeaders.size > 3000) reqHeaders.delete(reqHeaders.keys().next().value);
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object'] },
  ['requestHeaders', 'extraHeaders'],
);

chrome.webRequest.onResponseStarted.addListener(
  (d) => {
    onResponse(d).catch((e) => console.warn('onResponse', e));
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object', 'main_frame', 'sub_frame'] },
  ['responseHeaders'],
);

chrome.webRequest.onErrorOccurred.addListener((d) => reqHeaders.delete(d.requestId), { urls: ['<all_urls>'] });

async function onResponse(d) {
  if (d.tabId < 0) return;
  const hdr = reqHeaders.get(d.requestId) || {};
  reqHeaders.delete(d.requestId);
  if (d.statusCode < 200 || d.statusCode >= 300) return;
  if (d.initiator?.startsWith('chrome-extension://')) return;
  if (!/^https?:/.test(d.url)) return;

  const headers = {};
  for (const { name, value } of d.responseHeaders || []) headers[name.toLowerCase()] = value || '';
  const mime = (headers['content-type'] || '').split(';')[0].trim().toLowerCase();

  await ready;
  // Запоминаем Referer/Origin для всех медиа/xhr-хостов вкладки (сегменты часто на других CDN)
  if (d.type !== 'main_frame' && d.type !== 'sub_frame' && (hdr.referer || hdr.origin)) {
    const t = tabState(d.tabId);
    const host = hostOf(d.url);
    const prev = t.hosts[host];
    if (!prev || prev.referer !== (hdr.referer || '') || prev.origin !== (hdr.origin || '')) {
      t.hosts[host] = { referer: hdr.referer || '', origin: hdr.origin || '' };
      const keys = Object.keys(t.hosts);
      if (keys.length > 60) delete t.hosts[keys[0]];
      persist();
    }
  }

  // Дорожки YouTube: запоминаем подписанные ссылки, которые уже использует плеер
  // (в них есть рабочая подпись и параметр n), и не показываем их как «прямые файлы».
  const yt = ytStreamInfo(d.url);
  if (yt) {
    recordYoutubeStream(d.tabId, yt);
    return;
  }
  // Остальные запросы к googlevideo (SABR, служебные, реклама, плееры YouTube на других
  // сайтах) прямыми файлами не бывают — их не скачать отдельно от плеера.
  if (/(^|\.)googlevideo\.com$/i.test(hostOf(d.url))) return;

  const kind = classify(d.url, mime);
  if (!kind) return;

  let size = parseInt(headers['content-length'] || '0', 10) || 0;
  const cr = /bytes\s+(\d+)-\d+\/(\d+)/i.exec(headers['content-range'] || '');
  if (cr) size = parseInt(cr[2], 10) || size;

  await handleCandidate(d.tabId, { url: d.url, kind, mime, size, headers: hdr, source: 'network', frameUrl: d.documentUrl || d.initiator || '' });
}

// ------------------------------------------------------------------ обработка найденных медиа

const inflight = new Map(); // tabId|key -> Promise (не разбираем один манифест дважды)

/**
 * На страницах YouTube показываем только варианты самого ролика (данные плеера и HLS
 * эфира): посторонние медиа там — реклама, превью и служебные запросы, а не то, что смотрят.
 */
function onYoutubePage(t, c) {
  return [t.url, c.frameUrl].some((u) => u && isYoutubeUrl(u));
}

async function handleCandidate(tabId, c) {
  const t = tabState(tabId);
  c.seen ||= Date.now(); // когда запрос замечен: по этому времени отсеиваются ответы старой страницы
  if (c.source !== 'yt' && !c.explicit && onYoutubePage(t, c)) return;
  const key = dedupeKey(c.url);
  if (t.hidden.includes(key) || t.children.includes(key)) return;
  if (Object.values(t.items).some((it) => it.key === key || it.manifestKey === key)) return;
  const flightKey = `${tabId}|${key}`;
  if (inflight.has(flightKey)) return;

  const p = (async () => {
    if (c.kind === 'direct') await addDirect(tabId, t, key, c);
    else if (c.kind === 'hls') await addHls(tabId, t, key, c);
    else if (c.kind === 'dash') await addDash(tabId, t, key, c);
  })();
  inflight.set(flightKey, p);
  try {
    await p;
  } catch (e) {
    console.warn('Не удалось обработать', c.url, e);
  } finally {
    inflight.delete(flightKey);
  }
  if (t.track) tagTracks(t, (it) => it.found === c.seen && !it.track && c.seen - t.track.at <= TRACK_AFTER);
  // манифест разбирался, пока сайт сменил страницу без перезагрузки: это видео старой страницы
  if (t.navAt && c.seen < t.navAt - NAV_GRACE && dropStale(t, t.navAt)) {
    updateBadge(tabId);
    persist();
  }
}

function inStreamDirs(t, url) {
  return t.streamDirs.some((d) => url.startsWith(d));
}

const dirOf = (url) => {
  try {
    const u = new URL(url);
    return u.origin + u.pathname.replace(/[^/]*$/, '');
  } catch {
    return url;
  }
};

function addStreamDirs(tabId, t, urls) {
  let changed = false;
  for (const u of urls) {
    const d = dirOf(u);
    // не считаем «корень сайта» каталогом потока — слишком общий префикс
    // (dirOf возвращает исходную строку, если это не URL — такие пропускаем)
    if (!d || !/^https?:\/\/[^/]+\/./.test(d) || t.streamDirs.includes(d)) continue;
    t.streamDirs.push(d);
    changed = true;
  }
  if (t.streamDirs.length > 200) t.streamDirs.splice(0, t.streamDirs.length - 200);
  if (changed) {
    // убираем ранее добавленные «прямые» файлы, оказавшиеся сегментами потока
    for (const [id, it] of Object.entries(t.items)) {
      if (it.kind === 'direct' && it.source === 'network' && inStreamDirs(t, it.url)) delete t.items[id];
    }
  }
}

async function probe(url, tabId) {
  await applyHeaderRules(tabId, [url]);
  try {
    let r = await fetch(url, { method: 'HEAD', credentials: 'include' });
    if (!r.ok) r = await fetch(url, { headers: { Range: 'bytes=0-0' }, credentials: 'include' });
    if (!r.ok) return null;
    const mime = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    let size = parseInt(r.headers.get('content-length') || '0', 10) || 0;
    const cr = /\/(\d+)/.exec(r.headers.get('content-range') || '');
    if (cr) size = parseInt(cr[1], 10);
    try {
      r.body?.cancel();
    } catch { /* */ }
    return { mime, size };
  } catch {
    return null;
  }
}

async function addDirect(tabId, t, key, c) {
  if (c.source === 'network' && (SEGMENT_RE.test(new URL(c.url).pathname) || inStreamDirs(t, c.url))) return;
  let { mime, size } = c;
  if (c.source === 'dom' && !size) {
    const p = await probe(c.url, tabId);
    if (p) {
      mime = p.mime || mime;
      size = p.size;
      if (/mpegurl/i.test(mime)) return addHls(tabId, t, key, { ...c, mime });
      if (/dash\+xml/i.test(mime)) return addDash(tabId, t, key, { ...c, mime });
    }
  }
  if (size && size < settings.minSizeKB * 1024) return;
  const ext = extFromMime(mime) || extFromUrl(c.url) || 'mp4';
  const mediaType = (mime.startsWith('audio/') || MEDIA_EXTENSIONS[ext] === 'audio') ? 'audio' : 'video';
  const hint = /(\d{3,4})p\b/i.exec(c.url);
  const id = newId('m');
  t.items[id] = {
    id, key, kind: 'direct', url: c.url, mime, ext, size, mediaType, source: c.source,
    height: hint ? parseInt(hint[1], 10) : 0,
    label: mediaType === 'audio' ? tr('audio') : (hint ? `${hint[1]}p` : ''),
    headers: c.headers || {}, found: c.seen || Date.now(),
  };
  persist();
  updateBadge(tabId);
}

async function fetchManifest(tabId, url) {
  await applyHeaderRules(tabId, [url]);
  const r = await fetch(url, { credentials: 'include' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

async function addHls(tabId, t, key, c) {
  const text = await fetchManifest(tabId, c.url);
  const pl = parseM3U8(text, c.url);
  const group = newId('g');

  if (pl.type === 'master') {
    const childUrls = [...pl.variants.map((v) => v.url), ...pl.audio.filter((a) => a.url).map((a) => a.url)];
    for (const u of childUrls) {
      const k = dedupeKey(u);
      if (!t.children.includes(k)) t.children.push(k);
    }
    if (t.children.length > 500) t.children.splice(0, t.children.length - 500);
    // удаляем медиаплейлисты, которые успели добавиться до разбора мастера
    const childSet = new Set(childUrls.map(dedupeKey));
    for (const [id, it] of Object.entries(t.items)) if (it.kind === 'hls' && childSet.has(it.key)) delete t.items[id];
    addStreamDirs(tabId, t, childUrls);

    // Длительность/DRM/«живой эфир» — по лучшему варианту
    const variants = dedupeVariants(pl.variants);
    let info = { duration: 0, live: false, drm: pl.drm };
    const best = variants[0];
    if (best) {
      try {
        const vp = parseM3U8(await fetchManifest(tabId, best.url), best.url);
        info = { duration: vp.duration, live: vp.live, drm: pl.drm || vp.drm };
        addStreamDirs(tabId, t, vp.segments.slice(0, 2).map((s) => s.url));
      } catch { /* */ }
    }
    const pickAudio = (groupId) => {
      const cands = pl.audio.filter((a) => a.groupId === groupId && a.url);
      return cands.find((a) => a.default) || cands.find((a) => a.autoselect) || cands[0] || null;
    };
    for (const v of variants) {
      const audio = v.audioGroup ? pickAudio(v.audioGroup) : null;
      const id = newId('m');
      t.items[id] = {
        id, key: dedupeKey(v.url), manifestKey: key, group, kind: 'hls', url: v.url, audioUrl: audio?.url || null,
        masterUrl: c.url, width: v.width, height: v.height, bandwidth: v.bandwidth, codecs: v.codecs,
        frameRate: v.frameRate, duration: info.duration, live: info.live, drm: info.drm, mediaType: 'video',
        label: qualityLabel(v), estSize: info.duration && v.bandwidth ? (info.duration * v.bandwidth) / 8 : 0,
        audioName: audio ? audio.name || audio.language : '', headers: c.headers || {}, source: c.source,
        ytTitle: c.ytTitle || '', ytVideoId: c.ytVideoId || '', found: c.seen || Date.now(),
      };
    }
    // Отдельные аудиодорожки
    const seenAudio = new Set();
    for (const a of pl.audio) {
      if (!a.url || seenAudio.has(a.url)) continue;
      seenAudio.add(a.url);
      const id = newId('m');
      t.items[id] = {
        id, key: dedupeKey(a.url), manifestKey: key, group, kind: 'hls', url: a.url, audioOnly: true,
        masterUrl: c.url, duration: info.duration, live: info.live, drm: info.drm, mediaType: 'audio',
        label: `${tr('audio')}${a.name ? ' · ' + a.name : ''}${a.language && a.language !== a.name ? ' (' + a.language + ')' : ''}`,
        headers: c.headers || {}, source: c.source, ytTitle: c.ytTitle || '', ytVideoId: c.ytVideoId || '', found: c.seen || Date.now(),
      };
    }
  } else {
    if (t.children.includes(key)) return;
    if (!pl.segments.length) return;
    addStreamDirs(tabId, t, [c.url, ...pl.segments.slice(0, 2).map((s) => s.url)]);
    const hint = /(\d{3,4})p\b/i.exec(c.url);
    const audioOnly = pl.segments.every((s) => /\.(aac|m4a|mp3)(\?|$)/i.test(s.url));
    const id = newId('m');
    t.items[id] = {
      id, key, group, kind: 'hls', url: c.url, duration: pl.duration, live: pl.live, drm: pl.drm,
      height: hint ? parseInt(hint[1], 10) : 0,
      label: hint ? `${hint[1]}p` : audioOnly ? tr('audio') : pl.live ? tr('live') : tr('stream'), audioOnly,
      mediaType: audioOnly ? 'audio' : 'video', headers: c.headers || {}, source: c.source,
      ytTitle: c.ytTitle || '', ytVideoId: c.ytVideoId || '', found: c.seen || Date.now(),
    };
  }
  persist();
  updateBadge(tabId);
}

function dedupeVariants(variants) {
  // Одинаковое разрешение — оставляем лучший битрейт; сортировка от лучшего
  const sorted = [...variants].sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  const seen = new Set();
  return sorted.filter((v) => {
    const k = v.height ? `${v.height}|${v.frameRate || ''}` : v.url;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function addDash(tabId, t, key, c) {
  const text = await fetchManifest(tabId, c.url);
  const mpd = parseMpd(text, c.url);
  const group = newId('g');
  const videos = listReps(mpd, 'video');
  const audios = listReps(mpd, 'audio');

  const segUrls = [];
  for (const r of [...videos, ...audios]) {
    if (r.init) segUrls.push(r.init.url);
    if (r.segments[0]) segUrls.push(r.segments[0].url);
    if (r.segments.length === 1 && !t.hidden.includes(dedupeKey(r.segments[0].url))) t.hidden.push(dedupeKey(r.segments[0].url));
  }
  // одиночные файлы SegmentBase не должны появляться как «прямые» видео без звука
  for (const [id, it] of Object.entries(t.items)) if (it.kind === 'direct' && t.hidden.includes(it.key)) delete t.items[id];
  addStreamDirs(tabId, t, segUrls.filter((u) => !t.hidden.includes(dedupeKey(u))));

  // лучшая аудиодорожка: язык по умолчанию (role=main) или первый
  const audioLangs = [...new Set(audios.map((a) => a.lang))];
  const mainAudio = audios.find((a) => a.roles?.includes('main')) || audios[0] || null;
  const audioFor = (lang) => {
    const pool = audios.filter((a) => a.lang === lang);
    return pool.sort((a, b) => b.bandwidth - a.bandwidth)[0] || null;
  };
  const defaultAudio = mainAudio ? audioFor(mainAudio.lang) : null;

  const seen = new Set();
  for (const v of videos) {
    const k = `${v.height}|${v.codecs.split('.')[0]}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const id = newId('m');
    const bw = v.bandwidth + (defaultAudio?.bandwidth || 0);
    t.items[id] = {
      id, key: `${key}#v${v.id}`, manifestKey: key, group, kind: 'dash', url: c.url,
      dash: {
        video: { id: v.id, bandwidth: v.bandwidth },
        audio: defaultAudio ? { id: defaultAudio.id, bandwidth: defaultAudio.bandwidth, lang: defaultAudio.lang } : null,
      },
      width: v.width, height: v.height, bandwidth: bw, codecs: [v.codecs, defaultAudio?.codecs].filter(Boolean).join(','),
      frameRate: v.frameRate, duration: mpd.duration, live: mpd.dynamic, drm: v.drm || !!defaultAudio?.drm,
      mediaType: 'video', label: qualityLabel(v), estSize: mpd.duration && bw ? (mpd.duration * bw) / 8 : 0,
      audioName: defaultAudio?.lang || '', headers: c.headers || {}, source: c.source, found: c.seen || Date.now(),
    };
  }
  for (const lang of audioLangs) {
    const a = audioFor(lang);
    if (!a) continue;
    const id = newId('m');
    t.items[id] = {
      id, key: `${key}#a${a.id}`, manifestKey: key, group, kind: 'dash', url: c.url, audioOnly: true,
      dash: { video: null, audio: { id: a.id, bandwidth: a.bandwidth, lang: a.lang } },
      bandwidth: a.bandwidth, codecs: a.codecs, duration: mpd.duration, live: mpd.dynamic, drm: a.drm, mediaType: 'audio',
      label: `${tr('audio')}${a.lang ? ' · ' + a.lang : ''}${a.label ? ' · ' + a.label : ''}`,
      estSize: mpd.duration && a.bandwidth ? (mpd.duration * a.bandwidth) / 8 : 0,
      headers: c.headers || {}, source: c.source, found: c.seen || Date.now(),
    };
  }
  persist();
  updateBadge(tabId);
}

// ------------------------------------------------------------------ YouTube

const ytGroup = (videoId) => `yt:${videoId}`;

/** Заглушка вместо вариантов: объясняет, почему ролик нельзя скачать/записать. */
function addYoutubeLivePlaceholder(t, meta, note) {
  const group = ytGroup(meta.videoId);
  if (Object.values(t.items).some((it) => it.key === `${group}#live`)) return;
  const id = newId('m');
  t.items[id] = {
    id, key: `${group}#live`, group, kind: 'yt', url: '', mediaType: 'video', live: true,
    label: tr('live'), needsPlay: true,
    note: note || tr('liveSabr'),
    duration: 0, bandwidth: 0, size: 0, headers: {}, source: 'yt', ytTitle: meta.title, found: Date.now(),
  };
}

function forgetYoutubeGroup(t, videoId) {
  const group = ytGroup(videoId);
  for (const [id, it] of Object.entries(t.items)) if (it.group === group) delete t.items[id];
  delete t.yt[videoId];
  for (const [gv, vid] of Object.entries(t.ytIds || {})) if (vid === videoId) delete t.ytIds[gv];
}

/** Оставляет в памяти вкладки только последние ролики YouTube. */
function pruneYoutube(t, keepId) {
  const ids = Object.keys(t.yt || {});
  if (ids.length <= YT_KEEP) return;
  const stale = ids
    .filter((id) => id !== keepId)
    .sort((a, b) => (t.yt[b].updated || 0) - (t.yt[a].updated || 0))
    .slice(YT_KEEP - 1);
  for (const id of stale) forgetYoutubeGroup(t, id);
}

const YT_PENDING_MAX = 60;

/**
 * Какому ролику вкладки принадлежит перехваченная дорожка. Параметр id ссылки googlevideo
 * не равен videoId, поэтому сверяем его с id из данных плеера, а если их нет — clen/dur
 * формата с тем же itag (так реклама с тем же itag не подменяет дорожки ролика).
 */
function ytOwner(t, info) {
  const known = t.ytIds?.[info.gvId];
  if (known && t.yt[known]) return known;
  let best = null;
  const rank = { id: 3, size: 2, dur: 1 };
  for (const st of Object.values(t.yt)) {
    const m = ytStreamMatch(st.meta, info);
    if (!m) continue;
    const score = rank[m] * 1e13 + (st.updated || 0);
    if (!best || score > best.score) best = { videoId: st.videoId, score };
  }
  return best?.videoId || '';
}

/** Сохраняет ссылку на дорожку ролика; true — если что-то изменилось. */
function storeYoutubeStream(t, videoId, info) {
  const st = t.yt[videoId];
  if (!st) return false;
  (t.ytIds ||= {})[info.gvId] = videoId;
  const prev = st.urls[info.itag];
  if (prev && prev.url === info.url && prev.size >= (info.size || 0) && (!info.mime || info.mime === prev.mime)) return false;
  st.urls[info.itag] = {
    url: info.url,
    size: info.size || prev?.size || 0,
    mime: info.mime || prev?.mime || '',
    at: Date.now(),
  };
  const itags = Object.keys(st.urls);
  if (itags.length > 40) {
    itags.sort((a, b) => (st.urls[a].at || 0) - (st.urls[b].at || 0));
    delete st.urls[itags[0]];
  }
  st.updated = Date.now();
  return true;
}

/** Подписанная ссылка на дорожку из реального запроса плеера (webRequest). */
function recordYoutubeStream(tabId, info) {
  const t = tabState(tabId);
  const videoId = ytOwner(t, info);
  if (!videoId) {
    // данные плеера ещё не пришли (или это реклама) — отложим до addYoutubePlayerData
    const pending = (t.ytPending ||= []);
    const i = pending.findIndex((p) => p.gvId === info.gvId && p.itag === info.itag);
    if (i >= 0) pending.splice(i, 1);
    pending.push(info);
    if (pending.length > YT_PENDING_MAX) pending.splice(0, pending.length - YT_PENDING_MAX);
    persist();
    return;
  }
  if (!storeYoutubeStream(t, videoId, info)) return;
  syncYoutubeItems(tabId, t, videoId);
  persist();
}

/** Привязывает отложенные дорожки, когда появились данные плеера. */
function drainYoutubePending(t) {
  if (!t.ytPending?.length) return;
  t.ytPending = t.ytPending.filter((info) => {
    const videoId = ytOwner(t, info);
    if (!videoId) return true;
    storeYoutubeStream(t, videoId, info);
    return false;
  });
}

/** Данные плеера (ytInitialPlayerResponse) из MAIN-мира страницы. */
function addYoutubePlayerData(tabId, data) {
  const meta = parseYtPlayerResponse(data);
  if (!meta?.videoId) return;
  const t = tabState(tabId);
  const st = t.yt[meta.videoId] || (t.yt[meta.videoId] = { videoId: meta.videoId, urls: {} });
  if (JSON.stringify(st.meta || null) !== JSON.stringify(meta)) {
    st.meta = meta;
    st.itemsSig = '';
  }
  st.updated = Date.now();
  // раньше подхваченные «прямые файлы» на этой вкладке — мусор со страницы YouTube
  for (const [id, it] of Object.entries(t.items)) if (it.source !== 'yt') delete t.items[id];
  t.ytIds ||= {};
  for (const gv of meta.gvIds || []) t.ytIds[gv] = meta.videoId;
  if (meta.title) t.title = meta.title;
  if (meta.thumb) t.thumb = meta.thumb;
  // Прямой эфир: плеер отдаёт готовый HLS-манифест — дальше работает обычная запись HLS
  if (meta.live && meta.hlsUrl && !st.hlsTried) {
    st.hlsTried = true;
    handleCandidate(tabId, {
      url: meta.hlsUrl, kind: 'hls', mime: 'application/vnd.apple.mpegurl', size: 0,
      source: 'yt', ytTitle: meta.title, ytVideoId: meta.videoId, headers: { referer: t.url },
    })
      .then(() => {
        const loaded = Object.values(t.items).some((it) => it.kind === 'hls' && it.source === 'yt');
        if (!loaded) addYoutubeLivePlaceholder(t, meta, tr('liveNoHls'));
        updateBadge(tabId);
        persist();
      })
      .catch((e) => console.warn('YouTube HLS', e));
  }
  pruneYoutube(t, meta.videoId);
  drainYoutubePending(t);
  for (const id of Object.keys(t.yt)) syncYoutubeItems(tabId, t, id);
  persist();
}

/** Пересобирает варианты YouTube для ролика: качество из метаданных, ссылка из перехвата. */
function syncYoutubeItems(tabId, t, videoId) {
  const st = t.yt?.[videoId];
  if (!st?.meta) return;
  const meta = st.meta;
  const group = ytGroup(videoId);
  const descriptors = meta.live ? [] : buildYtItems(meta, st.urls);
  const sig = JSON.stringify([
    meta.title, meta.live, meta.duration,
    descriptors.map((d) => [d.itag, !!d.url, d.size, d.audioItag, d.audioUrl ? 1 : 0, d.mediaType]),
  ]);
  if (sig === st.itemsSig) return;
  st.itemsSig = sig;

  for (const [id, it] of Object.entries(t.items)) if (it.group === group) delete t.items[id];

  // HLS-манифеста нет (SABR/POST-поток) — записать такую трансляцию нельзя
  if (meta.live && !meta.hlsUrl) addYoutubeLivePlaceholder(t, meta);

  for (const d of descriptors) {
    const id = newId('m');
    t.items[id] = {
      id, key: `${group}#${d.itag}`, group, kind: 'yt', itag: d.itag,
      url: d.url, mime: d.mime, size: d.size, estSize: d.estSize,
      mediaType: d.mediaType, label: d.label,
      height: d.height || 0, width: d.width || 0, fps: d.fps || 0,
      bandwidth: d.bandwidth || 0, codecs: d.codecs || '',
      audioItag: d.audioItag || 0, audioUrl: d.audioUrl || null,
      audioSize: d.audioSize || 0, audioMime: d.audioMime || '', audioName: d.audioName || '',
      muxed: !!d.muxed, audioOnly: !!d.audioOnly,
      // при SABR ссылка так и не появится, сколько качество ни переключай
      needsPlay: !!d.needsPlay, note: d.needsPlay ? (meta.sabr ? tr('ytSabr') : tr('ytNeedsPlay')) : '',
      duration: meta.duration || 0, live: false, drm: false,
      ytTitle: meta.title, ytVideoId: videoId, headers: { referer: t.url }, source: 'yt', found: Date.now(),
    };
  }
  updateBadge(tabId);
  persist();
}

// ------------------------------------------------------------------ жизненный цикл вкладок

// ------------------------------------------------------------------ что играет (музыка)
//
// Музыкальные сайты сообщают трек через Media Session (content.js присылает nowPlaying).
// Трек привязывается к потоку по времени: плеер запрашивает файл трека чуть раньше или чуть
// позже, чем обновляет Media Session. Заранее подгруженный следующий трек получает своё
// название, когда начнёт играть.
const TRACK_BEFORE = 30000; // поток найден до смены трека не раньше этого и ещё без названия
const TRACK_RACE = 5000; // поток найден за эти мс до смены трека: он скорее нового трека
const TRACK_AFTER = 15000; // поток найден после смены трека не позже этого

function tagTracks(t, pick) {
  for (const it of Object.values(t.items)) {
    if (it.source !== 'yt' && pick(it)) it.track = t.track;
  }
}

/** Название файла по треку: «Исполнитель - Название». */
function trackName(track) {
  if (!track?.title) return '';
  return track.artist && !track.title.includes(track.artist) ? `${track.artist} - ${track.title}` : track.title;
}

function setNowPlaying(tabId, track) {
  const t = tabState(tabId);
  const str = (v) => (typeof v === 'string' ? v.trim().slice(0, 300) : '');
  const next = {
    title: str(track?.title), artist: str(track?.artist), album: str(track?.album),
    artwork: /^https?:\/\//i.test(track?.artwork || '') ? String(track.artwork).slice(0, 2000) : '',
  };
  if (!next.title) return;
  if (t.track && t.track.title === next.title && t.track.artist === next.artist && t.track.album === next.album) return;
  const at = Date.now();
  t.track = { ...next, at };
  tagTracks(t, (it) => (it.found || 0) >= at - TRACK_RACE || (!it.track && (it.found || 0) >= at - TRACK_BEFORE));
  persist();
}

/**
 * Адрес страницы без якоря. Якорь — часть адреса только у SPA с маршрутизацией по хэшу
 * («#/video/1», «#!/video/1»): обычный якорь («#comments») страницу не меняет.
 */
function pageKey(u) {
  const [base, hash = ''] = String(u || '').split('#');
  return /^[/!]/.test(hash) ? `${base}#${hash}` : base;
}

// Сайт с клиентским рендерингом (SPA) успевает запросить видео новой страницы чуть раньше,
// чем сменит адрес: найденное за эти миллисекунды до перехода относится уже к новой странице.
const NAV_GRACE = 2500;

/**
 * Убирает видео, найденные до перехода. Остаются YouTube (там свой учёт роликов) и трек,
 * который сейчас играет: музыка на SPA-сайтах не прерывается, пока пользователь листает страницы.
 */
function dropStale(t, navAt) {
  let removed = 0;
  for (const [id, it] of Object.entries(t.items)) {
    if (it.source === 'yt' || (it.found || 0) >= navAt - NAV_GRACE) continue;
    if (it.track && it.track.at === t.track?.at) continue; // сравнение по времени: после перезапуска фона это разные объекты
    delete t.items[id];
    removed++;
  }
  if (removed) {
    // медиаплейлисты убранных мастеров снова можно найти как самостоятельные
    const alive = new Set();
    for (const it of Object.values(t.items)) {
      alive.add(it.key);
      if (it.audioUrl) alive.add(dedupeKey(it.audioUrl));
    }
    t.children = t.children.filter((k) => alive.has(k));
  }
  return removed;
}

/**
 * Переход внутри SPA (history.pushState, маршрут в хэше): страница не перезагружалась,
 * поэтому сбрасываем только найденное для прежнего адреса и просим скрипты страницы
 * (во всех фреймах) заново сообщить, какие видео сейчас на ней есть.
 */
function softNavigate(tabId, t, url) {
  t.navAt = Date.now();
  t.url = url;
  if (!isYoutubeUrl(url)) t.thumb = ''; // на YouTube обложку задают данные плеера
  dropStale(t, t.navAt);
  updateBadge(tabId);
  if (!isYoutubeUrl(url)) {
    Promise.resolve()
      .then(() => chrome.tabs.sendMessage(tabId, { cmd: 'saveitlocal:rescan' }))
      .catch(() => { /* на странице нет скрипта (служебная страница, магазин) */ });
  }
}

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  await ready;
  const t = state.tabs[tabId];
  if (info.url && t && pageKey(info.url) !== pageKey(t.url)) {
    if (info.status === 'loading') {
      // новая страница — сбрасываем найденное (заголовки хостов оставляем: CDN часто те же)
      const hosts = t.hosts;
      delete state.tabs[tabId];
      tabState(tabId).hosts = hosts;
      updateBadge(tabId);
    } else {
      softNavigate(tabId, t, info.url);
    }
  }
  const ts = tabState(tabId);
  if (tab.url) ts.url = tab.url;
  if (tab.title) ts.title = tab.title;
  persist();
  if (info.status === 'complete') updateBadge(tabId);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  delete state.tabs[tabId];
  persist();
});

// ------------------------------------------------------------------ offscreen-документ

async function offscreenExists() {
  try {
    const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return ctx.length > 0;
  } catch {
    return false;
  }
}

let creatingOffscreen = null;
async function ensureOffscreen() {
  if (await offscreenExists()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: 'offscreen.html',
        reasons: ['BLOBS', 'WORKERS'],
        justification: 'Downloading HLS/DASH segments and assembling the video file',
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

async function maybeCloseOffscreen() {
  // офскрин нужен только задачам, которые качает и собирает движок расширения
  const busy = Object.values(state.jobs).some(
    (j) => ['hls', 'dash', 'yt'].includes(j.kind) && ['queued', 'running', 'muxing', 'saving', 'paused'].includes(j.status),
  );
  if (!busy && (await offscreenExists())) {
    try {
      await chrome.offscreen.closeDocument();
    } catch { /* */ }
  }
}

function toOffscreen(msg) {
  return chrome.runtime.sendMessage({ target: 'offscreen', ...msg });
}

// ------------------------------------------------------------------ загрузки

function buildBaseName(item, tab) {
  const track = trackName(item.track);
  if (track) return sanitizeFilename(track); // трек: качество в имени не нужно
  let title = (item.ytTitle || tab?.title || '').trim().replace(/\s+-\s+YouTube$/i, '');
  if (!title || /^https?:\/\//.test(title)) {
    try {
      const u = new URL(item.url);
      title = decodeURIComponent(u.pathname.split('/').pop() || u.hostname).replace(/\.[a-z0-9]{2,5}$/i, '');
    } catch {
      title = 'video';
    }
  }
  let name = title;
  if (settings.addQuality && item.label && item.kind !== 'direct' && item.mediaType !== 'audio') {
    name += ` [${item.label.replace(/ · /g, ' ')}]`;
  }
  else if (settings.addQuality && item.kind === 'direct' && item.height) name += ` [${item.height}p]`;
  return sanitizeFilename(name);
}

function withFolder(name) {
  const folder = sanitizeFilename(settings.subfolder || '', 60);
  return settings.subfolder && folder ? `${folder}/${name}` : name;
}

async function startDownload(tabId, itemId) {
  await ready;
  const t = state.tabs[tabId];
  const item = t?.items[itemId];
  if (!item) throw new Error(tr('mediaGone'));
  if (item.drm) throw new Error(tr('drmBlocked'));
  if (item.needsPlay || !item.url) {
    throw new Error(item.note || tr('variantNoLink'));
  }
  // Эфир YouTube: в ссылках на сегменты есть n-challenge, который решает только JS плеера,
  // поэтому из браузера сегменты не скачать. Записывает помощник через yt-dlp.
  const ytLive = item.source === 'yt' && item.live && /^[\w-]{1,32}$/.test(item.ytVideoId || '');
  if (ytLive) {
    // помощник могли обновить только что: без «live» в кэше спрашиваем его заново
    await checkYtdlp(!ytdlpCanLive());
    if (ytdlpCanLive()) {
      return startYtdlpJob(tabId, {
        url: ytWatchUrl(item.ytVideoId), title: item.ytTitle || t.title, live: true,
        format: item.height ? { height: item.height } : null,
      });
    }
  }

  const base = buildBaseName(item, t);
  const job = {
    id: newId('j'), tabId, itemId, kind: item.kind, title: base, label: item.label || '', live: !!item.live,
    status: 'queued', started: false, created: Date.now(),
    progress: { done: 0, total: 0, bytes: 0, estBytes: item.estSize || item.size || 0 },
    files: [], error: '', pageUrl: t.url,
  };
  if (ytLive) job.ytLive = true; // без помощника пробуем сами, а при ошибке подскажем про помощник
  if (item.live && item.kind === 'dash') {
    job.status = 'error';
    job.error = tr('dashLiveUnsupported');
    state.jobs[job.id] = job;
    persist();
    return job;
  }
  // Всё нужное для запуска запоминаем сразу: к тому времени, как подойдёт очередь,
  // вкладку могут закрыть или увести на другую страницу.
  if (item.kind === 'direct') {
    job.launch = { url: item.url, filename: withFolder(`${base}.${item.ext || 'mp4'}`) };
  } else {
    job.launch = {
      spec: {
        jobId: job.id,
        kind: item.kind,
        url: item.url,
        audioUrl: item.audioUrl || null,
        audioOnly: !!item.audioOnly,
        dash: item.dash || null,
        size: item.size || 0,
        mime: item.mime || '',
        audioSize: item.audioSize || 0,
        audioMime: item.audioMime || '',
        estBytes: item.estSize || 0,
        live: !!item.live,
        // теги трека (Media Session) для собранного файла
        tags: item.track ? { title: item.track.title, artist: item.track.artist, album: item.track.album } : null,
      },
    };
  }
  state.jobs[job.id] = job;
  // правила Referer/Origin остаются и после закрытия вкладки
  await applyHeaderRules(tabId, [item.url, item.audioUrl].filter(Boolean));
  // эфир очереди не ждёт: пропущенное время уже не записать
  if (item.live) await launchJob(job);
  persist();
  await pump(); // есть свободное место — задача уходит в работу сразу
  return job;
}

// ------------------------------------------------------------------ очередь и пауза
//
// Одновременно качаются не больше settings.maxJobs задач (загрузка и сборка: файл в это
// время занимает память); остальные ждут в статусе «queued» и стартуют по порядку
// добавления, когда освобождается место. Пауза освобождает место, «Продолжить» ставит
// задачу обратно в очередь. Задача, которую уже начинали (started), продолжается с того
// места, где встала: движок держит скачанное в памяти офскрина, Chrome — недокачанный
// файл, yt-dlp — файлы .part на диске.

const SLOT_STATUSES = ['running', 'muxing'];
let pumpRun = null; // идущий проход очереди (один на всех)
let pumpAgain = false;
let pumpQueued = false;

function schedulePump() {
  if (pumpQueued) return;
  pumpQueued = true;
  Promise.resolve().then(() => {
    pumpQueued = false;
    pump().catch((e) => console.warn('pump', e));
  });
}

/**
 * Запустить задачи из очереди, пока есть места. Повторный вызов во время прохода не
 * запускает второй (иначе одна задача стартовала бы дважды): он просит пройти очередь
 * ещё раз и ждёт общий проход.
 */
function pump() {
  if (pumpRun) {
    pumpAgain = true;
    return pumpRun;
  }
  pumpRun = (async () => {
    await ready;
    do {
      pumpAgain = false;
      const limit = Math.max(1, Math.min(50, Number(settings.maxJobs) || DEFAULT_SETTINGS.maxJobs));
      const jobs = Object.values(state.jobs);
      let active = jobs.filter((j) => SLOT_STATUSES.includes(j.status)).length;
      const waiting = jobs
        // yt-dlp, который ещё останавливается после паузы, не запускаем второй раз
        .filter((j) => j.status === 'queued' && !nativePorts.has(j.id))
        .sort((a, b) => a.created - b.created);
      for (const job of waiting) {
        if (active >= limit) break;
        if (job.status !== 'queued') continue; // пока запускали предыдущие, её остановили
        active++;
        await launchJob(job);
      }
    } while (pumpAgain);
  })().finally(() => {
    pumpRun = null;
  });
  return pumpRun;
}

/** Запустить задачу или продолжить начатую (после паузы). */
async function launchJob(job) {
  const first = !job.started;
  job.status = 'running';
  job.started = true;
  delete job.error;
  try {
    if (job.kind === 'direct') {
      if (first) {
        const id = await chrome.downloads.download({
          url: job.launch.url, filename: job.launch.filename, saveAs: settings.saveAs, conflictAction: 'uniquify',
        });
        job.downloadIds = [id];
      } else {
        for (const id of job.downloadIds || []) await chrome.downloads.resume(id);
      }
    } else if (job.kind === 'ytdlp') {
      await launchYtdlp(job);
    } else {
      await ensureOffscreen();
      if (first) {
        const spec = { ...job.launch.spec, concurrency: settings.concurrency, remux: settings.remux, lang: lang() };
        await toOffscreen({ cmd: 'start', spec });
      } else {
        await toOffscreen({ cmd: 'resume', jobId: job.id });
      }
    }
  } catch (e) {
    if (job.status === 'running') {
      job.status = 'error';
      job.error = job.kind === 'direct' ? e.message || String(e) : tr('startFailed', e.message || e);
    }
  }
  // пока запускали, задачу могли отменить или поставить на паузу
  if (job.status === 'cancelled') await stopLaunched(job);
  else if (job.status === 'paused') await applyPause(job);
  persist();
}

/** Остановить то, что запустилось уже после отмены задачи. */
async function stopLaunched(job) {
  for (const id of job.downloadIds || []) await chrome.downloads.cancel(id).catch(() => {});
  if (['hls', 'dash', 'yt'].includes(job.kind)) toOffscreen({ cmd: 'cancel', jobId: job.id }).catch(() => {});
  if (job.kind === 'ytdlp') {
    const port = nativePorts.get(job.id);
    try {
      port?.postMessage({ cmd: 'cancel' });
    } catch { /* */ }
    finishNative(job.id);
  }
}

/** Можно ли поставить задачу на паузу (эфир — нет, сборку файла — нет). */
function canPause(job) {
  if (job.live) return false;
  if (job.status === 'queued') return true;
  if (job.status !== 'running') return false;
  // старый помощник паузу не понимает: закрытие соединения для него — отмена
  return job.kind !== 'ytdlp' || ytdlpCanPause();
}

async function pauseJob(jobId) {
  const job = state.jobs[jobId];
  if (!job || !canPause(job)) return;
  const wasRunning = job.status === 'running';
  job.status = 'paused';
  persist();
  if (wasRunning) await applyPause(job);
}

async function applyPause(job) {
  if (job.kind === 'direct') {
    for (const id of job.downloadIds || []) await chrome.downloads.pause(id).catch(() => {});
  } else if (job.kind === 'ytdlp') {
    // хост остановит yt-dlp и ответит «paused» со списком начатых файлов
    try {
      nativePorts.get(job.id)?.postMessage({ cmd: 'pause' });
    } catch { /* соединение уже закрыто */ }
  } else {
    await toOffscreen({ cmd: 'pause', jobId: job.id }).catch(() => {});
  }
}

function resumeJob(jobId) {
  const job = state.jobs[jobId];
  if (job?.status !== 'paused') return;
  job.status = 'queued'; // стартует, когда подойдёт очередь (сразу, если есть место)
  persist();
}

async function onJobFinished(jobId, files) {
  const job = state.jobs[jobId];
  if (!job) return;
  job.status = 'saving';
  job.downloadIds = [];
  job.blobs = {};
  for (const f of files) {
    try {
      const id = await chrome.downloads.download({
        url: f.blobUrl,
        filename: withFolder(`${job.title}${f.suffix || ''}.${f.ext}`),
        saveAs: settings.saveAs,
        conflictAction: 'uniquify',
      });
      job.downloadIds.push(id);
      job.blobs[id] = f.blobUrl;
      job.files.push({ ext: f.ext, size: f.size });
    } catch (e) {
      // пользователь отменил диалог «Сохранить как» и т.п.
      toOffscreen({ cmd: 'revoke', blobUrl: f.blobUrl }).catch(() => {});
      job.error = e.message || String(e);
    }
  }
  if (!job.downloadIds.length) {
    job.status = 'error';
    job.error = job.error || tr('saveFailed');
    maybeCloseOffscreen();
  } else if (job.status === 'saving') {
    // маленький blob мог сохраниться раньше, чем его id попал в downloadIds, —
    // тогда событие onChanged уже прошло мимо, и задача зависла бы в «Сохранение…»
    await reconcileDownloads(job);
  }
  persist();
}

function notify(job, ok) {
  if (!settings.notify) return;
  chrome.notifications.create(`job-${job.id}`, {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: ok ? tr('notifyDone') : tr('notifyError'),
    message: ok ? job.title : `${job.title}\n${job.error || ''}`,
    silent: true,
  }).catch(() => {});
}

/**
 * Сверяет задачу с состоянием её загрузок в chrome.downloads: освобождает blob: URL
 * завершённых файлов и выставляет итоговый статус, когда все файлы закончились.
 */
async function reconcileDownloads(job) {
  if (!job.downloadIds?.length || !['running', 'saving', 'cancelled'].includes(job.status)) return;
  const results = (await Promise.all(job.downloadIds.map((id) => chrome.downloads.search({ id }).catch(() => [])))).flat();
  const states = job.downloadIds.map((id) => results.find((r) => r.id === id)?.state || 'interrupted');
  job.downloadIds.forEach((id, i) => {
    if (states[i] !== 'in_progress' && job.blobs?.[id]) {
      toOffscreen({ cmd: 'revoke', blobUrl: job.blobs[id] }).catch(() => {});
      delete job.blobs[id];
    }
  });
  if (job.status === 'cancelled' || states.some((s) => s === 'in_progress')) {
    persist();
    return;
  }
  if (states.every((s) => s === 'complete')) {
    job.status = 'done';
    job.finished = Date.now();
    notify(job, true);
  } else {
    const r = results.find((x) => x.state === 'interrupted');
    if (r?.error === 'USER_CANCELED') job.status = 'cancelled';
    else {
      job.status = 'error';
      job.error = tr('downloadInterrupted', r?.error || tr('unknownError'));
      notify(job, false);
    }
  }
  persist();
  maybeCloseOffscreen();
}

chrome.downloads.onChanged.addListener(async (delta) => {
  await ready;
  if (delta.paused) {
    // пауза и продолжение из панели загрузок браузера
    const job = Object.values(state.jobs).find((j) => j.kind === 'direct' && j.downloadIds?.includes(delta.id));
    if (job && delta.paused.current && job.status === 'running') job.status = 'paused';
    else if (job && !delta.paused.current && ['paused', 'queued'].includes(job.status)) job.status = 'running';
    if (job) persist();
  }
  if (!delta.state) return;
  const st = delta.state.current;
  if (st !== 'complete' && st !== 'interrupted') return;
  const job = Object.values(state.jobs).find((j) => j.downloadIds?.includes(delta.id));
  if (job) await reconcileDownloads(job);
});

async function cancelJob(jobId) {
  const job = state.jobs[jobId];
  if (!job || ['done', 'error', 'cancelled'].includes(job.status)) return;
  const prev = job.status;
  job.status = 'cancelled';
  if (job.kind === 'ytdlp') {
    const port = nativePorts.get(jobId);
    if (port) {
      try {
        port.postMessage({ cmd: 'cancel' });
      } catch { /* хост уже закрылся */ }
      finishNative(jobId); // закрытие соединения хост тоже понимает как отмену
    } else if (job.started) {
      discardYtdlp(job); // на паузе: yt-dlp не работает, недокачанное убираем по списку
    }
    persist();
    return;
  }
  if (job.downloadIds?.length && ['running', 'saving', 'paused', 'queued'].includes(prev)) {
    for (const id of job.downloadIds) await chrome.downloads.cancel(id).catch(() => {});
  }
  if (job.kind !== 'direct' && job.started && ['queued', 'running', 'muxing', 'paused'].includes(prev)) {
    toOffscreen({ cmd: 'cancel', jobId }).catch(() => {});
  }
  persist();
  setTimeout(maybeCloseOffscreen, 500);
}

// ------------------------------------------------------------------ yt-dlp через Native Messaging
//
// YouTube отдаёт браузерному плееру адаптивные форматы через SABR, поэтому лучшее
// качество качает установленный рядом yt-dlp (помощник: helper/, для разработки — tools/wsl-host/). Расширение передаёт ему
// ссылку на ролик и cookie youtube.com из браузера — вход в аккаунт не нужен ещё раз.

const NATIVE_HOST = 'com.saveitlocal.ytdlp';
const nativePorts = new Map(); // jobId -> Port
const YTDLP_TTL_OK = 5 * 60 * 1000;
const YTDLP_TTL_FAIL = 30 * 1000;
let ytdlpStatus = null; // { ok, version, hostVersion, error, at }
let ytdlpChecking = null;

function nativeErrorText(message) {
  const m = message || '';
  if (/not found/i.test(m)) return tr('helperNotInstalled');
  if (/forbidden/i.test(m)) return tr('helperForbidden');
  if (/exited|communicating/i.test(m)) return tr('helperCrashed');
  return tr('helperGeneric', m || tr('connectionClosed'));
}

/** Установлен ли хост и какая версия yt-dlp (результат кэшируется). */
function checkYtdlp(force = false) {
  const ttl = ytdlpStatus?.ok ? YTDLP_TTL_OK : YTDLP_TTL_FAIL;
  if (!force && ytdlpStatus && Date.now() - ytdlpStatus.at < ttl) return Promise.resolve(ytdlpStatus);
  // через then: sendNativeMessage может бросить исключение синхронно
  ytdlpChecking ||= Promise.resolve()
    .then(() => chrome.runtime.sendNativeMessage(NATIVE_HOST, { cmd: 'ping', lang: lang() }))
    .then((r) => (r?.type === 'pong'
      ? { ok: true, version: r.ytdlp || '', hostVersion: r.version || '', features: Array.isArray(r.features) ? r.features : [], error: '' }
      : { ok: false, version: '', error: r?.message || tr('helperBadReply') }))
    .catch((e) => ({ ok: false, version: '', error: nativeErrorText(e?.message) }))
    .then((s) => {
      ytdlpStatus = { ...s, at: Date.now() };
      ytdlpChecking = null;
      return ytdlpStatus;
    });
  return ytdlpChecking;
}

const YTDLP_ACTIVE = ['running', 'muxing'];

/** a >= b для версий вида 2.1.0 */
function versionAtLeast(a, b) {
  const pa = String(a || '').split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < pb.length; i++) {
    const x = pa[i] || 0;
    if (x !== pb[i]) return x > pb[i];
  }
  return true;
}

/** Помощник 2.1+ умеет паузу (останавливает yt-dlp, не удаляя недокачанное). */
function ytdlpCanPause() {
  return !!ytdlpStatus?.ok && versionAtLeast(ytdlpStatus.hostVersion, '2.1.0');
}

/** Помощник умеет записывать эфир через yt-dlp (команда stop заканчивает запись). */
function ytdlpCanLive() {
  return !!ytdlpStatus?.ok && !!ytdlpStatus.features?.includes('live');
}

/** Отмена yt-dlp на паузе: процесса нет, недокачанное удаляет хост по списку файлов. */
function discardYtdlp(job) {
  const req = job.launch?.req || {};
  Promise.resolve()
    .then(() => chrome.runtime.sendNativeMessage(NATIVE_HOST, {
      cmd: 'discard', lang: lang(), url: req.url || '', paths: job.partials || [],
      subfolder: req.subfolder || '', outDir: req.outDir || '',
    }))
    .catch((e) => console.warn('discard', e));
}

function finishNative(jobId) {
  const port = nativePorts.get(jobId);
  nativePorts.delete(jobId);
  try {
    port?.disconnect();
  } catch { /* уже закрыт */ }
}

function onNativeMessage(jobId, m) {
  const job = state.jobs[jobId];
  if (!job) return;
  if (m?.type === 'paused') {
    // yt-dlp остановлен; файлы, которые он начал, понадобятся, если задачу отменят
    job.partials = [...new Set([...(job.partials || []), ...(m.partials || [])])];
    finishNative(jobId);
    persist(); // место в очереди освободилось
    return;
  }
  // итог, пришедший уже после нажатия паузы, тоже принимаем
  if (!YTDLP_ACTIVE.includes(job.status) && !(job.status === 'paused' && m?.type !== 'progress')) return;
  if (m?.type === 'progress' && m.phase === 'live') {
    // запись эфира: размер записанного и сколько идёт запись
    job.status = 'running';
    job.progress = { ...job.progress, bytes: m.bytes || 0, duration: Number(m.elapsed) || 0, live: true, phase: 'live' };
  } else if (m?.type === 'progress') {
    job.status = m.phase === 'mux' ? 'muxing' : 'running';
    job.progress = { ...job.progress, bytes: m.bytes || 0, estBytes: m.total || 0, phase: m.phase, live: false };
  } else if (m?.type === 'done') {
    job.status = 'done';
    job.finished = Date.now();
    job.localPath = m.path || '';
    job.winPath = m.winPath || '';
    const ext = /\.([a-z0-9]{2,5})$/i.exec(m.path || '')?.[1]?.toLowerCase() || '';
    job.files = [{ ext: ext || 'mp4', size: m.size || 0 }];
    notify(job, true);
    finishNative(jobId);
  } else if (m?.type === 'error') {
    job.status = 'error';
    job.error = m.message || tr('ytdlpError');
    notify(job, false);
    finishNative(jobId);
  }
  persist();
}

/** Cookie, которые браузер отправил бы на этот адрес (хост ещё раз отсеет чужие). */
async function cookiesFor(url) {
  const list = await chrome.cookies.getAll({ url });
  return list.map((c) => ({
    domain: c.domain, name: c.name, value: c.value, path: c.path, secure: c.secure,
    httpOnly: c.httpOnly, hostOnly: c.hostOnly, expirationDate: c.expirationDate || 0,
  }));
}

// ---- список форматов, которые yt-dlp реально может скачать (yt-dlp -J через хост)

const YT_FORMATS_TTL = 30 * 60 * 1000; // подписанные ссылки YouTube живут часами — полчаса с запасом
const YT_FORMATS_RETRY = 2 * 60 * 1000; // после ошибки не дёргаем yt-dlp на каждое открытие попапа
const formatsInflight = new Map(); // `${tabId}|${videoId}` -> Promise

/** Ролик, который сейчас открыт во вкладке: последний обновлённый не-эфир. */
function currentYtVideo(t) {
  return Object.values(t?.yt || {})
    .filter((st) => st.meta && !st.meta.live)
    .sort((a, b) => (b.updated || 0) - (a.updated || 0))[0]?.videoId || '';
}

function fetchYtFormats(tabId, videoId, force = false) {
  const t = state.tabs[tabId];
  const st = t?.yt?.[videoId];
  if (!st) return Promise.resolve(null);
  const key = `${tabId}|${videoId}`;
  if (formatsInflight.has(key)) return formatsInflight.get(key);
  const f = st.fmt;
  const age = Date.now() - (f?.at || 0);
  if (!force && f && ((f.status === 'ok' && age < YT_FORMATS_TTL) || (f.status === 'error' && age < YT_FORMATS_RETRY))) {
    return Promise.resolve(f);
  }
  st.fmt = { status: 'loading', list: f?.list || [], error: '', at: Date.now() };
  persist();
  const p = (async () => {
    let result;
    try {
      const r = await chrome.runtime.sendNativeMessage(NATIVE_HOST, {
        cmd: 'formats', url: ytWatchUrl(videoId), cookies: await cookiesFor(ytWatchUrl(videoId)), lang: lang(),
      });
      result = r?.type === 'formats'
        ? { status: 'ok', list: Array.isArray(r.formats) ? r.formats : [], error: '' }
        : { status: 'error', list: [], error: r?.message || tr('ytdlpNoFormats') };
    } catch (e) {
      result = { status: 'error', list: [], error: nativeErrorText(e?.message) };
    }
    // вкладка могла уйти на другую страницу — пишем, только если ролик ещё на месте
    const cur = state.tabs[tabId]?.yt?.[videoId];
    if (cur) {
      cur.fmt = { ...result, at: Date.now() };
      persist();
    }
    return cur?.fmt || null;
  })().finally(() => formatsInflight.delete(key));
  formatsInflight.set(key, p);
  return p;
}

const ytWatchUrl = (videoId) => `https://www.youtube.com/watch?v=${videoId}`;

/** Музыкальный сайт: главная кнопка качает трек, имя файла — «Исполнитель - Трек». */
function isMusicPage(url) {
  try {
    return MUSIC_HOSTS.test(new URL(url).hostname);
  } catch {
    return false;
  }
}
const MUSIC_HOSTS = /(^|\.)(music\.youtube\.com|music\.yandex\.[a-z]+|soundcloud\.com|music\.apple\.com|deezer\.com|bandcamp\.com|zvuk\.com)$/i;

/**
 * Другие сайты (Rutube и т.п.): спрашиваем yt-dlp, какие форматы он может скачать для адреса
 * страницы. Если сайт ему знаком, попап покажет карточку yt-dlp: MP4 любого размера,
 * собранный на компьютере. Запрашиваем, только когда на странице уже найдено видео.
 */
function fetchPageFormats(tabId, force = false) {
  const t = state.tabs[tabId];
  const url = t?.url || '';
  if (!/^https?:/i.test(url) || isYoutubeUrl(url)) return Promise.resolve(null);
  const key = `${tabId}|page|${url}`;
  if (formatsInflight.has(key)) return formatsInflight.get(key);
  const f = t.pageFmt?.url === url ? t.pageFmt : null;
  const age = Date.now() - (f?.at || 0);
  if (!force && f && ((f.status === 'ok' && age < YT_FORMATS_TTL) || (f.status === 'error' && age < YT_FORMATS_RETRY))) {
    return Promise.resolve(f);
  }
  t.pageFmt = { url, status: 'loading', list: [], title: '', duration: 0, error: '', at: Date.now() };
  persist();
  const p = (async () => {
    let result;
    try {
      const r = await chrome.runtime.sendNativeMessage(NATIVE_HOST, {
        cmd: 'formats', url, referer: url, cookies: await cookiesFor(url), lang: lang(),
      });
      result = r?.type === 'formats'
        ? { status: 'ok', list: Array.isArray(r.formats) ? r.formats : [], title: r.title || '', duration: Number(r.duration) || 0, error: '' }
        : { status: 'error', list: [], error: r?.message || tr('ytdlpNoFormats') };
    } catch (e) {
      result = { status: 'error', list: [], error: nativeErrorText(e?.message) };
    }
    const cur = state.tabs[tabId];
    if (cur && cur.url === url) {
      cur.pageFmt = { url, title: '', duration: 0, ...result, at: Date.now() };
      persist();
    }
    return cur?.pageFmt || null;
  })().finally(() => formatsInflight.delete(key));
  formatsInflight.set(key, p);
  return p;
}

/** Что показать в попапе о форматах роликов вкладки (без подписанных ссылок). */
function ytFormatsFor(t) {
  const out = {};
  for (const st of Object.values(t?.yt || {})) {
    if (st.fmt) out[st.videoId] = { status: st.fmt.status, list: st.fmt.list || [], error: st.fmt.error || '' };
  }
  return out;
}

/** Подпись задачи по выбранному формату: «1080p60 · VP9», «звук · Opus». */
function ytdlpLabel(audioOnly, format, maxHeight) {
  const codec = { h264: 'H.264', h265: 'H.265', vp9: 'VP9', av1: 'AV1', aac: 'AAC', opus: 'Opus' };
  if (audioOnly) return `yt-dlp · ${tr('labelSound')}${codec[format?.acodec] ? ' · ' + codec[format.acodec] : ''}`;
  const h = Number(format?.height) || 0;
  if (h) {
    const fps = Number(format.fps) > 31 ? Math.round(format.fps) : '';
    return `yt-dlp · ${h}p${fps}${codec[format.vcodec] ? ' · ' + codec[format.vcodec] : ''}`;
  }
  return `yt-dlp · ${maxHeight ? tr('upTo', `${maxHeight}p`) : tr('labelBest')}`;
}

async function startYtdlp(tabId, videoId, audioOnly, format = null) {
  await ready;
  if (!/^[\w-]{1,32}$/.test(videoId || '')) throw new Error(tr('badVideoId'));
  const t = state.tabs[tabId];
  const st = t?.yt?.[videoId];
  return startYtdlpJob(tabId, {
    url: ytWatchUrl(videoId), title: st?.meta?.title || t?.title || videoId, audioOnly, format,
    music: isMusicPage(t?.url),
  });
}

/**
 * Загрузка через yt-dlp по любому адресу: страница ролика (yt-dlp сам найдёт видео) или
 * прямая ссылка на поток HLS/DASH (тогда fileTitle — название страницы для имени файла).
 */
async function startYtdlpJob(tabId, { url, referer = '', title = '', fileTitle = '', audioOnly = false, format = null, live = false, music = false }) {
  await ready;
  if (!/^https?:\/\//i.test(url || '')) throw new Error(tr('badVideoId'));
  const t = state.tabs[tabId];
  const maxHeight = Number(settings.autoMaxHeight) || 0;
  // выбор из попапа: только известные поля — строку -f из них соберёт хост
  const fmt = format && typeof format === 'object'
    ? {
      id: String(format.id || '').slice(0, 40),
      height: Number(format.height) || 0,
      fps: Number(format.fps) || 0,
      vcodec: String(format.vcodec || ''),
      acodec: String(format.acodec || ''),
      lang: String(format.lang || '').slice(0, 20),
      muxed: !!format.muxed,
    }
    : null;
  const job = {
    id: newId('j'), tabId, itemId: '', kind: 'ytdlp', title: sanitizeFilename(title || fileTitle || t?.title || url),
    label: ytdlpLabel(audioOnly, fmt, maxHeight),
    live: !!live, status: 'queued', started: false, created: Date.now(),
    progress: { done: 0, total: 0, bytes: 0, estBytes: 0, live: !!live }, files: [], error: '', pageUrl: t?.url || '',
    // запрос запоминаем целиком: после паузы yt-dlp запускается с ним же и докачивает файлы
    launch: {
      req: {
        url,
        referer,
        title: fileTitle,
        audioOnly: !!audioOnly,
        format: fmt,
        maxHeight,
        preferCodec: settings.preferCodec,
        subfolder: settings.subfolder || '',
        outDir: settings.ytdlpDir || '',
        concurrency: settings.concurrency,
        live: !!live,
        // трек: имя «Исполнитель - Трек» (помощник берёт его из метаданных yt-dlp)
        music: !!music && !!audioOnly,
        audioFormat: audioOnly && settings.musicFormat === 'mp3' ? 'mp3' : '',
      },
    },
  };
  state.jobs[job.id] = job;
  // эфир очереди не ждёт: пропущенное время уже не записать
  if (live) await launchJob(job);
  persist();
  await pump(); // есть свободное место — задача уходит в работу сразу
  return job;
}

/** Соединиться с помощником и запустить (или продолжить после паузы) загрузку yt-dlp. */
async function launchYtdlp(job) {
  const { req } = job.launch;
  let cookies = [];
  try {
    cookies = await cookiesFor(req.url);
  } catch (e) {
    console.warn('cookies', e);
  }
  if (job.status !== 'running') return; // пока читали cookie, задачу отменили или остановили
  let port;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST);
  } catch (e) {
    job.status = 'error';
    job.error = nativeErrorText(e?.message);
    return;
  }
  nativePorts.set(job.id, port);
  port.onMessage.addListener((m) => onNativeMessage(job.id, m));
  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError?.message; // прочитать обязательно, иначе ошибка в консоли
    if (nativePorts.get(job.id) === port) nativePorts.delete(job.id);
    const j = state.jobs[job.id];
    if (j && YTDLP_ACTIVE.includes(j.status)) {
      j.status = 'error';
      j.error = nativeErrorText(err);
      notify(j, false);
      if (/not found|forbidden/i.test(err || '')) ytdlpStatus = { ok: false, version: '', error: j.error, at: Date.now() };
    }
    persist();
  });
  port.postMessage({ cmd: 'download', lang: lang(), ...req, cookies });
}

// ------------------------------------------------------------------ сообщения

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target === 'offscreen') return false; // адресовано офскрину
  handleMessage(msg, sender).then(
    (r) => sendResponse({ ok: true, ...r }),
    (e) => sendResponse({ ok: false, error: e.message || String(e) }),
  );
  return true;
});

async function handleMessage(msg, sender) {
  await ready;
  switch (msg.cmd) {
    // --- от content script
    case 'ytPlayer': {
      const tabId = sender.tab?.id;
      if (tabId == null || tabId < 0) return {};
      // данные плеера принимаем только из верхнего фрейма YouTube
      if (sender.frameId || !isYoutubeUrl(sender.url)) return {};
      addYoutubePlayerData(tabId, msg.data);
      return {};
    }
    case 'nowPlaying': {
      const tabId = sender.tab?.id;
      if (tabId == null || tabId < 0) return {};
      if (msg.pageUrl && sender.tab?.url && pageKey(msg.pageUrl) !== pageKey(sender.tab.url) && !sender.frameId) return {};
      setNowPlaying(tabId, msg.track);
      return {};
    }
    case 'pageMedia': {
      const tabId = sender.tab?.id;
      if (tabId == null || tabId < 0) return {};
      const t = tabState(tabId);
      if (msg.isTop) {
        // скрипт страницы мог заметить смену адреса раньше браузера (SPA). Адрес должен
        // совпадать с текущим адресом вкладки: запоздавшее сообщение ушедшей страницы не в счёт
        const now = msg.pageUrl && pageKey(msg.pageUrl);
        if (now && sender.tab?.url && now !== pageKey(sender.tab.url)) return {}; // сообщение ушедшей страницы
        if (now && t.url && now !== pageKey(t.url) && /^https?:/i.test(msg.pageUrl)) {
          softNavigate(tabId, t, msg.pageUrl);
        }
        // og:image YouTube после перехода остаётся от прежнего ролика: там обложка из данных плеера
        if (msg.thumb && !(isYoutubeUrl(t.url) && t.thumb)) t.thumb = msg.thumb;
        if (msg.title && !t.title) t.title = msg.title;
      }
      for (const m of msg.media || []) {
        const ext = extFromUrl(m.url);
        const kind = ext === 'm3u8' ? 'hls' : ext === 'mpd' ? 'dash' : 'direct';
        handleCandidate(tabId, {
          url: m.url, kind, mime: '', size: 0, source: 'dom',
          headers: { referer: sender.url || t.url }, frameUrl: sender.url || '',
        });
      }
      return {};
    }

    // --- от offscreen
    case 'jobProgress': {
      const job = state.jobs[msg.jobId];
      if (job && ['running', 'muxing', 'paused', 'queued'].includes(job.status)) {
        job.progress = { ...job.progress, ...msg.progress };
        // на паузе статус не меняем: это досчитываются прерванные куски
        if (msg.progress.phase === 'mux') job.status = 'muxing';
        persist();
      }
      return {};
    }
    case 'jobFinished':
      if (state.jobs[msg.jobId]?.status === 'cancelled') {
        for (const f of msg.files) toOffscreen({ cmd: 'revoke', blobUrl: f.blobUrl }).catch(() => {});
        return {};
      }
      await onJobFinished(msg.jobId, msg.files);
      return {};
    case 'jobFailed': {
      const job = state.jobs[msg.jobId];
      if (job && job.status !== 'cancelled') {
        job.status = 'error';
        job.error = job.ytLive ? `${msg.error}. ${tr('ytLiveNeedsHelper')}` : msg.error;
        notify(job, false);
        persist();
      }
      maybeCloseOffscreen();
      return {};
    }

    // --- от попапа
    case 'getState':
      return { state: await popupState(msg.tabId), settings };
    case 'download':
      return { job: await startDownload(msg.tabId, msg.itemId) };
    case 'cancel':
      await cancelJob(msg.jobId);
      return {};
    case 'pause':
      await pauseJob(msg.jobId);
      return {};
    case 'resume':
      resumeJob(msg.jobId);
      return {};
    case 'stopLive': {
      const job = state.jobs[msg.jobId];
      if (job?.kind === 'ytdlp') {
        // помощник завершит yt-dlp и соберёт записанное в MP4, итог придёт сообщением done
        try {
          nativePorts.get(msg.jobId)?.postMessage({ cmd: 'stop' });
        } catch { /* хост уже закрылся */ }
        return {};
      }
      await toOffscreen({ cmd: 'stop', jobId: msg.jobId }).catch(() => {});
      return {};
    }
    case 'removeJob':
      delete state.jobs[msg.jobId];
      persist();
      return {};
    case 'clearFinished':
      for (const [id, j] of Object.entries(state.jobs)) {
        if (['done', 'error', 'cancelled'].includes(j.status)) delete state.jobs[id];
      }
      persist();
      return {};
    case 'showFile': {
      const job = state.jobs[msg.jobId];
      if (job?.kind === 'ytdlp' && job.localPath) {
        const r = await chrome.runtime.sendNativeMessage(NATIVE_HOST, { cmd: 'reveal', path: job.localPath, lang: lang() })
          .catch((e) => {
            throw new Error(nativeErrorText(e?.message));
          });
        // хост сообщает, если Проводник открыть не удалось (файл удалён и т.п.)
        if (r?.type === 'revealed' && !r.ok) throw new Error(r.message || tr('revealFailed'));
        if (r?.type === 'error') throw new Error(r.message);
      } else if (job?.downloadIds?.[0] != null) chrome.downloads.show(job.downloadIds[0]);
      return {};
    }
    case 'ytdlp':
      return { job: await startYtdlp(msg.tabId, msg.videoId, msg.audioOnly, msg.format) };
    case 'ytdlpUrl': {
      // другие сайты: страница целиком (source: 'page') или найденный поток HLS/DASH
      const t = state.tabs[msg.tabId];
      const page = t?.url || '';
      if (msg.source === 'page') {
        return {
          job: await startYtdlpJob(msg.tabId, {
            url: page, referer: page, title: t?.pageFmt?.title || t?.title, audioOnly: msg.audioOnly, format: msg.format,
            music: isMusicPage(page),
          }),
        };
      }
      const item = t?.items?.[msg.itemId];
      if (!item || !['hls', 'dash'].includes(item.kind)) throw new Error(tr('mediaGone'));
      const title = trackName(item.track) || item.ytTitle || t.title || '';
      return {
        job: await startYtdlpJob(msg.tabId, {
          url: item.masterUrl || item.url, referer: page, title, fileTitle: title, audioOnly: msg.audioOnly, format: msg.format,
          music: !!item.track,
        }),
      };
    }
    case 'ytdlpPageFormats':
      fetchPageFormats(msg.tabId, !!msg.force).catch(() => {});
      return {};
    case 'ytdlpFormats':
      fetchYtFormats(msg.tabId, msg.videoId, !!msg.force).catch(() => {});
      return {};
    case 'ytdlpCheck':
      return { ytdlp: await checkYtdlp(true) };
    case 'clearTab':
      if (state.tabs[msg.tabId]) state.tabs[msg.tabId].items = {};
      updateBadge(msg.tabId);
      persist();
      return {};
    case 'pickFolder': {
      // Диалог Windows открывает хост; попап при этом теряет фокус и закрывается,
      // поэтому выбранную папку сохраняет фон, а не попап.
      const r = await chrome.runtime.sendNativeMessage(NATIVE_HOST, {
        cmd: 'pickFolder', initial: settings.ytdlpDir || '', subfolder: settings.subfolder || '', lang: lang(),
      }).catch((e) => {
        throw new Error(nativeErrorText(e?.message));
      });
      if (r?.type === 'error') throw new Error(r.message);
      if (r?.type === 'picked' && r.path) {
        settings = { ...settings, ytdlpDir: r.path };
        await chrome.storage.local.set({ settings });
      }
      return { path: r?.path || '', settings };
    }
    case 'saveSettings':
      applySettings(msg.settings);
      await chrome.storage.local.set({ settings });
      return { settings };
    default:
      return {};
  }
}

async function popupState(tabId) {
  const t = state.tabs[tabId];
  // прогресс прямых загрузок берём из chrome.downloads
  const directJobs = Object.values(state.jobs).filter((j) => j.downloadIds?.length && ['running', 'saving', 'paused'].includes(j.status));
  if (directJobs.length) {
    const all = await chrome.downloads.search({ state: 'in_progress' }).catch(() => []);
    for (const j of directJobs) {
      if (j.kind !== 'direct') continue;
      const d = all.find((x) => x.id === j.downloadIds[0]);
      if (d) j.progress = { ...j.progress, bytes: d.bytesReceived, estBytes: d.totalBytes > 0 ? d.totalBytes : j.progress.estBytes };
    }
  }
  const items = t ? Object.values(t.items) : [];
  // хост yt-dlp проверяем только когда на вкладке есть видео (запуск помощника не бесплатный)
  if (items.length) {
    checkYtdlp()
      .then((s) => {
        if (!s?.ok) return null;
        // хост на месте — заранее узнаём, какие форматы yt-dlp может скачать
        const videoId = currentYtVideo(state.tabs[tabId]);
        if (videoId) return fetchYtFormats(tabId, videoId);
        return fetchPageFormats(tabId);
      })
      .catch(() => {});
  }
  return {
    tab: t ? { url: t.url, title: t.title, thumb: t.thumb, track: t.track || null, music: isMusicPage(t.url) } : null,
    items,
    jobs: Object.values(state.jobs)
      .sort((a, b) => b.created - a.created)
      .map(({ launch, blobs, partials, ...j }) => ({ ...j, canPause: canPause(j) })),
    ytdlp: ytdlpStatus ? { ok: ytdlpStatus.ok, version: ytdlpStatus.version, error: ytdlpStatus.error } : null,
    ytFormats: ytFormatsFor(t),
    pageFormats: t?.pageFmt && t.pageFmt.url === t.url ? {
      status: t.pageFmt.status, list: t.pageFmt.list || [], title: t.pageFmt.title || '',
      duration: t.pageFmt.duration || 0, error: t.pageFmt.error || '',
    } : null,
  };
}

// ------------------------------------------------------------------ контекстное меню

chrome.runtime.onInstalled.addListener(async () => {
  await ready; // язык из настроек
  // при обновлении расширения пункт уже существует — без removeAll create() падает
  // с ошибкой «duplicate id»
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'vg-download',
      title: tr('ctxDownload'),
      contexts: ['video', 'audio', 'link'],
      targetUrlPatterns: ['http://*/*', 'https://*/*'],
    });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  await ready;
  const url = info.srcUrl || info.linkUrl;
  if (!url || !/^https?:/.test(url) || !tab?.id) return;
  const ext = extFromUrl(url);
  const kind = ext === 'm3u8' ? 'hls' : ext === 'mpd' ? 'dash' : 'direct';
  const t = tabState(tab.id);
  const key = dedupeKey(url);
  // явный выбор пользователя в контекстном меню — даже на странице YouTube
  await handleCandidate(tab.id, {
    url, kind, mime: '', size: 0, source: 'dom', explicit: true, headers: { referer: info.pageUrl || '' },
  });
  // для прямого файла — сразу качаем; для потоков — лучшее качество
  const items = Object.values(t.items).filter((it) => it.key === key || it.manifestKey === key);
  const best = items.filter((i) => !i.audioOnly).sort((a, b) => (b.height || 0) - (a.height || 0))[0] || items[0];
  if (best) startDownload(tab.id, best.id).catch(() => {});
  else if (kind === 'direct') {
    chrome.downloads.download({ url, saveAs: settings.saveAs, conflictAction: 'uniquify' }).catch(() => {});
  }
});
