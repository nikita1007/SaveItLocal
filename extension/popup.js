import { formatBytes, formatDuration } from './lib/util.js';
import { t, tn, setLang, lang, LANGS, LANG_NAMES } from './lib/i18n.js';

const $ = (sel) => document.querySelector(sel);

/** Безопасное построение DOM (строки со страниц не попадают в innerHTML). */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v; // только для собственных SVG-иконок
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const ICONS = {
  download: '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M11 4h2v8.2l3.3-3.3 1.4 1.4L12 16l-5.7-5.7 1.4-1.4 3.3 3.3V4ZM5 18h14v2H5v-2Z"/></svg>',
  record: '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><circle cx="12" cy="12" r="6" fill="currentColor"/></svg>',
  copy: '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M8 3h11a2 2 0 0 1 2 2v11h-2V5H8V3Zm-3 4h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Zm0 2v10h10V9H5Z"/></svg>',
  close: '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="m6.4 5 5.6 5.6L17.6 5 19 6.4 13.4 12l5.6 5.6-1.4 1.4-5.6-5.6L6.4 19 5 17.6l5.6-5.6L5 6.4 6.4 5Z"/></svg>',
  folder: '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M3 5a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Z"/></svg>',
  stop: '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"/></svg>',
  pause: '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M7 5h3.5v14H7V5Zm6.5 0H17v14h-3.5V5Z"/></svg>',
  play: '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M8 5.5v13a1 1 0 0 0 1.5.86l10.4-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z"/></svg>',
};
const icon = (name) => h('span', { html: ICONS[name], style: 'display:inline-flex' });

let tabId = null;
let activeTab = 'media';
let lastItemsSig = '';
let settings = {};
let ytdlp = null; // { ok, version, error } — установлен ли хост yt-dlp (null — ещё не проверяли)
const speed = new Map(); // jobId -> { bytes, t, bps }

function send(msg) {
  return chrome.runtime.sendMessage(msg).then((r) => {
    if (r && r.ok === false) throw new Error(r.error);
    return r;
  });
}

let toastTimer;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

// ------------------------------------------------------------------ вкладки

function selectTab(name) {
  activeTab = name;
  for (const b of document.querySelectorAll('nav button')) b.classList.toggle('active', b.dataset.tab === name);
  for (const s of document.querySelectorAll('.tab')) s.classList.toggle('active', s.id === `tab-${name}`);
}
for (const b of document.querySelectorAll('nav button')) b.addEventListener('click', () => selectTab(b.dataset.tab));

// ------------------------------------------------------------------ список медиа

function codecName(codecs) {
  if (!codecs) return '';
  const names = codecs.split(',').map((c) => {
    c = c.trim().toLowerCase();
    if (c.startsWith('avc')) return 'H.264';
    if (c.startsWith('hvc') || c.startsWith('hev')) return 'H.265';
    if (c.startsWith('vp09') || c === 'vp9') return 'VP9';
    if (c.startsWith('vp8')) return 'VP8';
    if (c.startsWith('av01')) return 'AV1';
    if (c.startsWith('mp4a')) return 'AAC';
    if (c === 'opus') return 'Opus';
    if (c === 'ac-3') return 'AC3';
    if (c === 'ec-3') return 'E-AC3';
    if (c === 'flac') return 'FLAC';
    return '';
  });
  const audio = new Set(['AAC', 'Opus', 'AC3', 'E-AC3', 'FLAC']);
  const uniq = [...new Set(names.filter(Boolean))];
  return [...uniq.filter((n) => !audio.has(n)), ...uniq.filter((n) => audio.has(n))].join('/');
}

const CODEC_RANK = {
  compat: { 'H.264': 0, 'H.265': 1, VP9: 2, AV1: 3 },
  size: { AV1: 0, 'H.265': 1, VP9: 2, 'H.264': 3 },
};
const KIND_RANK = { direct: 0, hls: 1, yt: 2, dash: 3 };

const videoCodec = (it) => codecName(it.codecs).split('/')[0] || '';
const isBlocked = (it) => it.drm || it.needsPlay || (it.live && it.kind === 'dash');
const blockReason = (it) => {
  if (it.drm) return t('reasonDrm');
  if (it.needsPlay) return it.note || t('ytNeedsPlay');
  if (it.live && it.kind === 'dash') return t('dashLiveUnsupported');
  return '';
};

function sortOptions(items) {
  const pref = CODEC_RANK[settings.preferCodec] || CODEC_RANK.compat;
  // доступные варианты — первыми, недоступные (DRM, SABR…) — в конце списка
  return [...items].sort((a, b) =>
    isBlocked(a) - isBlocked(b)
    || (b.height || 0) - (a.height || 0)
    || (pref[videoCodec(a)] ?? 9) - (pref[videoCodec(b)] ?? 9)
    || (b.bandwidth || 0) - (a.bandwidth || 0)
    || (b.size || 0) - (a.size || 0));
}

/** Вариант для автовыбора: лучшее качество не выше лимита, предпочитаемый кодек. */
function autoPick(items) {
  const usable = items.filter((i) => !isBlocked(i));
  const videos = usable.filter((i) => i.mediaType !== 'audio');
  if (!videos.length) return usable.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0] || null;
  const max = Number(settings.autoMaxHeight) || 0;
  const pool = max ? videos.filter((v) => !v.height || v.height <= max) : videos;
  const pref = CODEC_RANK[settings.preferCodec] || CODEC_RANK.compat;
  return [...(pool.length ? pool : videos)].sort((a, b) =>
    (b.height || 0) - (a.height || 0)
    || (pref[videoCodec(a)] ?? 9) - (pref[videoCodec(b)] ?? 9)
    || KIND_RANK[a.kind] - KIND_RANK[b.kind]
    || (b.bandwidth || 0) - (a.bandwidth || 0)
    || (b.size || 0) - (a.size || 0))[0];
}

const QUALITY_RE = /(?<=[._/=-])(144|240|360|480|540|576|720|1080|1440|2160|4320)p?(?=[._/&-]|$)/g;

/** Ключ «одного видео»: манифест HLS/DASH или путь прямого файла без качества. */
function rawGroupKey(it) {
  if (it.group) return it.group;
  try {
    const u = new URL(it.url);
    return `d:${u.host}${u.pathname.replace(QUALITY_RE, '#')}`;
  } catch {
    return `d:${it.url}`;
  }
}

/** Группирует варианты по видео; HLS и DASH одной длительности считаются одним видео. */
function buildGroups(items) {
  const map = new Map();
  for (const it of items) {
    const k = rawGroupKey(it);
    if (!map.has(k)) map.set(k, { keys: [k], items: [] });
    map.get(k).items.push(it);
  }
  const groups = [...map.values()];
  for (const g of groups) g.duration = Math.max(0, ...g.items.map((i) => i.duration || 0));
  // слияние по длительности (один ролик часто отдаётся и как HLS, и как DASH)
  const merged = [];
  const isYt = (g) => g.items.some((i) => i.kind === 'yt' || i.source === 'yt');
  for (const g of groups.sort((a, b) => b.duration - a.duration)) {
    const yt = isYt(g);
    const same = g.duration > 5 && merged.find((m) => !m.yt && !yt
      && Math.abs(m.duration - g.duration) < 1.5 && m.live === g.items.some((i) => i.live));
    if (same) {
      same.items.push(...g.items);
      same.keys.push(...g.keys);
    } else merged.push({ ...g, yt: yt || undefined, live: g.items.some((i) => i.live) });
  }
  for (const g of merged) {
    g.key = g.keys.sort().join('+');
    g.videos = sortOptions(g.items.filter((i) => i.mediaType !== 'audio'));
    g.audios = [...g.items.filter((i) => i.mediaType === 'audio')].sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
    g.auto = autoPick(g.items);
    g.kinds = [...new Set(g.items.map((i) => i.kind))];
    g.maxHeight = Math.max(0, ...g.videos.map((v) => v.height || 0));
    g.drm = g.items.every(isBlocked);
  }
  // главное видео (самое длинное) — первым; прямые файлы без длительности — в конце по размеру
  return merged.sort((a, b) => b.duration - a.duration || Math.max(0, ...b.items.map((i) => i.size || 0)) - Math.max(0, ...a.items.map((i) => i.size || 0)));
}

function kindBadge(kind, ext) {
  if (kind === 'hls') return h('span', { class: 'badge hls' }, 'HLS');
  if (kind === 'dash') return h('span', { class: 'badge dash' }, 'DASH');
  if (kind === 'yt') return h('span', { class: 'badge yt' }, 'YouTube');
  return h('span', { class: 'badge file' }, (ext || 'file').toUpperCase());
}

function itemMeta(it, { withRes = false } = {}) {
  const meta = [];
  if (withRes && it.width && it.height) meta.push(`${it.width}×${it.height}`);
  if (it.frameRate && it.frameRate > 31) meta.push(`${Math.round(it.frameRate)} fps`);
  const codec = codecName(it.codecs);
  if (codec) meta.push(codec);
  if (it.size) meta.push(formatBytes(it.size));
  else if (it.estSize) meta.push(`~${formatBytes(it.estSize)}`);
  if (it.audioName && it.kind !== 'direct' && it.mediaType !== 'audio') meta.push(t('metaSound', it.audioName));
  return meta;
}

async function startItem(it, btn) {
  if (btn) btn.disabled = true;
  try {
    await send({ cmd: 'download', tabId, itemId: it.id });
    toast(it.live ? t('toastRecording') : t('toastStarted', it.label || t('fileWord')));
    selectTab('jobs');
  } catch (err) {
    toast(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ------------------------------------------------------------------ yt-dlp
//
// На YouTube, когда установлен хост yt-dlp, все качества качаются через него: серых
// «недоступных» строк нет. Список качеств — из `yt-dlp -J` (что он реально может скачать),
// а пока его нет — из данных плеера.

let ytFormats = {}; // videoId -> { status: 'loading'|'ok'|'error', list, error }

const VCODEC_KEY = { 'H.264': 'h264', 'H.265': 'h265', VP9: 'vp9', AV1: 'av1' };
const ACODEC_KEY = { AAC: 'aac', Opus: 'opus' };
const fpsTag = (fps) => (fps > 31 ? String(Math.round(fps)) : '');

async function startYtdlp(videoId, audioOnly, btn, format = null, label = '') {
  return startYtdlpMsg({ cmd: 'ytdlp', tabId, videoId, audioOnly, format }, btn, label);
}

/** Запуск задачи yt-dlp: YouTube (cmd: 'ytdlp') или другой сайт (cmd: 'ytdlpUrl'). */
async function startYtdlpMsg(msg, btn, label = '') {
  if (btn) btn.disabled = true;
  try {
    await send(msg);
    toast(`${t('toastYtdlpStarted')}${label ? ` · ${label}` : ''}`);
    selectTab('jobs');
  } catch (err) {
    toast(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function sortYtVideos(list) {
  const pref = CODEC_RANK[settings.preferCodec] || CODEC_RANK.compat;
  return list.sort((a, b) => b.height - a.height
    || (b.fps > 31) - (a.fps > 31)
    || (pref[a.codec] ?? 9) - (pref[b.codec] ?? 9)
    || (b.size || 0) - (a.size || 0));
}

const sortYtAudios = (list) => list.sort((a, b) => (a.codec === 'AAC' ? 0 : 1) - (b.codec === 'AAC' ? 0 : 1)
  || (b.kbps || 0) - (a.kbps || 0));

/** Варианты из списка форматов yt-dlp: одно разрешение+fps+кодек — одна строка. */
function ytOptionsFromYtdlp(list, duration = 0) {
  // у HLS точного размера нет — оцениваем по битрейту (кбит/с) и длительности
  const sizeOf = (f) => f.size || (f.tbr && duration ? Math.round(f.tbr * 125 * duration) : 0);
  const usable = list.filter((f) => !f.drm);
  const audioOnly = usable.filter((f) => f.vcodec === 'none' && f.acodec !== 'none');
  // звук, который yt-dlp добавит к видео без звука, — для оценки итогового размера
  const companion = sortYtAudios(audioOnly.map((f) => ({ f, codec: codecName(f.acodec), kbps: f.abr || f.tbr })))[0]?.f;
  const better = (a, b) => {
    const http = (f) => (/^https?$/.test(f.protocol) ? 1 : 0); // прямые дорожки быстрее HLS
    return http(a) - http(b) || (a.tbr || 0) - (b.tbr || 0);
  };
  const videos = new Map();
  const audios = new Map();
  for (const f of usable) {
    if (f.vcodec !== 'none' && f.height) {
      const codec = codecName(f.vcodec);
      const key = `${f.height}|${fpsTag(f.fps)}|${codec}`;
      if (!videos.has(key) || better(f, videos.get(key)) > 0) videos.set(key, f);
    } else if (f.vcodec === 'none' && f.acodec !== 'none') {
      const key = `${codecName(f.acodec) || f.acodec}|${f.lang}`;
      const prev = audios.get(key);
      if (!prev || (f.abr || f.tbr || 0) > (prev.abr || prev.tbr || 0)) audios.set(key, f);
    }
  }
  const langs = new Set([...audios.values()].map((f) => f.lang).filter(Boolean));
  return {
    videos: sortYtVideos([...videos.values()].map((f) => {
      const codec = codecName(f.vcodec);
      const muxed = f.acodec !== 'none';
      const own = sizeOf(f);
      const size = own ? own + (muxed ? 0 : (companion && sizeOf(companion)) || 0) : 0;
      const exact = !!f.size && muxed;
      return {
        label: `${f.height}p${fpsTag(f.fps)}`, height: f.height, fps: f.fps, codec, size,
        // контейнер исходной дорожки не показываем: итог yt-dlp сводит в MP4
        meta: [codec, size && `${exact ? '' : '~'}${formatBytes(size)}`].filter(Boolean).join(' · '),
        format: { id: f.id, height: f.height, fps: f.fps, vcodec: VCODEC_KEY[codec] || '', muxed },
      };
    })),
    audios: sortYtAudios([...audios.values()].map((f) => {
      const codec = codecName(f.acodec) || f.acodec;
      const kbps = Math.round(f.abr || f.tbr || 0);
      return {
        label: [codec, kbps && t('kbps', kbps)].filter(Boolean).join(' '), codec, kbps, size: f.size,
        meta: [langs.size > 1 && f.lang, f.size && formatBytes(f.size), f.ext].filter(Boolean).join(' · '),
        format: { id: f.id, acodec: ACODEC_KEY[codec] || '', lang: f.lang },
      };
    })),
  };
}

/** Варианты из данных плеера — пока yt-dlp не прислал свой список (или не смог). */
function ytOptionsFromPlayer(items) {
  const yt = items.filter((i) => i.kind === 'yt' && !i.live);
  return {
    videos: sortYtVideos(yt.filter((i) => i.mediaType !== 'audio').map((it) => {
      const codec = videoCodec(it);
      const size = it.estSize || it.size || 0;
      return {
        label: it.label || `${it.height}p`, height: it.height || 0, fps: it.fps || 0, codec, size,
        meta: [codec, size && `~${formatBytes(size)}`].filter(Boolean).join(' · '),
        format: { id: String(it.itag || ''), height: it.height, fps: it.fps, vcodec: VCODEC_KEY[codec] || '', muxed: !!it.muxed },
      };
    })),
    audios: sortYtAudios(yt.filter((i) => i.mediaType === 'audio').map((it) => {
      const codec = codecName(it.codecs);
      const kbps = Math.round((it.bandwidth || 0) / 1000);
      return {
        label: [codec, kbps && t('kbps', kbps)].filter(Boolean).join(' '), codec, kbps, size: it.size,
        meta: it.size ? `~${formatBytes(it.size)}` : '',
        format: { id: String(it.itag || ''), acodec: ACODEC_KEY[codec] || '' },
      };
    })),
  };
}

/** Что качает кнопка «Скачать»: лучшее не выше лимита из настроек. */
function ytAutoOption(videos) {
  const max = Number(settings.autoMaxHeight) || 0;
  return videos.find((v) => !max || v.height <= max) || videos[videos.length - 1] || null;
}

function ytOptionRow(videoId, opt, audioOnly, isAuto, start = null) {
  return h('div', { class: 'opt' },
    h('button', {
      class: 'opt-main',
      title: t('downloadVia', `${audioOnly ? t('labelSound') + ' ' : ''}${opt.label}`),
      onclick: (e) => (start ? start(e.currentTarget) : startYtdlp(videoId, audioOnly, e.currentTarget, opt.format, opt.label)),
    },
    h('span', { class: 'opt-q' }, opt.label),
    isAuto && h('span', { class: 'tag-auto' }, t('auto')),
    h('span', { class: 'opt-meta' }, opt.meta)));
}

const openMenus = new Set();

function optionRow(it, isAuto) {
  const blocked = isBlocked(it);
  const reason = blockReason(it);
  const row = h('div', { class: `opt${blocked ? ' disabled' : ''}` },
    h('button', {
      class: 'opt-main',
      title: reason || t('downloadItem', it.label || '').trim(),
      disabled: blocked || null,
      onclick: (e) => startItem(it, e.currentTarget),
    },
    kindBadge(it.kind, it.ext),
    h('span', { class: 'opt-q' }, it.label || (it.mediaType === 'audio' ? t('audio') : t('video'))),
    isAuto && h('span', { class: 'tag-auto' }, t('auto')),
    it.drm && h('span', { class: 'badge drm' }, 'DRM'),
    h('span', { class: 'opt-meta' }, itemMeta(it).join(' · '))),
    h('button', {
      class: 'btn ghost',
      title: it.url ? t('copyLink') : t('noLinkYet'),
      'aria-label': t('copyLink'),
      disabled: !it.url || null,
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(it.masterUrl || it.url);
          toast(t('linkCopied'));
        } catch {
          toast(t('copyFailed'));
        }
      },
    }, icon('copy')));
  return row;
}

function groupCard(g, index, total, pageTitle) {
  const auto = g.auto;
  const name = total === 1 ? t('videoTitle') : t('videoTitleN', index + 1);
  const facts = [];
  if (g.live) facts.push(t('live'));
  else if (g.duration) facts.push(formatDuration(g.duration));
  if (g.maxHeight) facts.push(t('upTo', g.videos[0]?.label || g.maxHeight + 'p'));
  else if (!g.videos.length && g.audios.length) facts.push(t('factAudioOnly'));
  const variants = g.items.length;
  facts.push(tn('variants', variants));

  // почему часть вариантов серая — видно сразу, а не только при наведении
  const notes = [...new Set(g.items.filter(isBlocked).map(blockReason).filter(Boolean))];
  // ролик YouTube (не эфир): лучшее качество можно взять через yt-dlp
  const ytVideoId = g.yt && !g.live ? g.items.find((i) => i.ytVideoId)?.ytVideoId || '' : '';
  const viaYtdlp = !!ytVideoId && !!ytdlp?.ok;
  let note = notes[0] || '';
  if (ytVideoId && note && ytdlp && !ytdlp.ok) {
    note = t('noteInstallHelper', note);
  }

  // YouTube + хост yt-dlp: все качества качаются через yt-dlp, серых строк нет
  let yt = null;
  if (viaYtdlp) {
    const fi = ytFormats[ytVideoId];
    yt = fi?.status === 'ok' && fi.list.length ? ytOptionsFromYtdlp(fi.list) : ytOptionsFromPlayer(g.items);
    yt.auto = ytAutoOption(yt.videos);
    if (!fi || fi.status === 'loading') note = t('noteCheckingFormats');
    else if (fi.status === 'error') note = t('noteFormatsError', fi.error);
    else note = '';
    facts.length = g.duration ? 1 : 0;
    if (yt.videos[0]) facts.push(t('upTo', yt.videos[0].label));
    const n = yt.videos.length + yt.audios.length;
    facts.push(tn('variants', n));
  }

  const open = openMenus.has(g.key);
  const menu = h('div', { class: 'vmenu', hidden: !open || null });
  if (yt) {
    const videoRows = () => {
      if (!yt.videos.length) return;
      menu.append(h('div', { class: 'opt-title' }, t('sectionVideo')));
      yt.videos.forEach((o) => menu.append(ytOptionRow(ytVideoId, o, false, !musicPage && o === yt.auto)));
    };
    const audioRows = () => {
      if (!yt.audios.length) return;
      menu.append(h('div', { class: 'opt-title' }, t('sectionAudio')));
      yt.audios.forEach((o, i) => menu.append(ytOptionRow(ytVideoId, o, true, musicPage && i === 0)));
    };
    if (musicPage) {
      audioRows();
      videoRows();
    } else {
      videoRows();
      audioRows();
    }
    if (ytFormats[ytVideoId]?.status === 'error') {
      menu.append(h('button', {
        class: 'link-btn',
        onclick: () => send({ cmd: 'ytdlpFormats', tabId, videoId: ytVideoId, force: true }).catch(() => {}),
      }, t('retryFormats')));
    }
  } else {
    if (g.videos.length) {
      if (g.audios.length) menu.append(h('div', { class: 'opt-title' }, t('sectionVideo')));
      g.videos.forEach((it) => menu.append(optionRow(it, it === auto)));
    }
    if (g.audios.length) {
      menu.append(h('div', { class: 'opt-title' }, t('sectionAudio')));
      g.audios.forEach((it) => menu.append(optionRow(it, it === auto)));
    }
    // Поток HLS/DASH с сайта, которого yt-dlp не знает: тот же поток через помощник —
    // MP4 любого размера, собранный на компьютере (браузер больше 2 ГБ в MP4 не соберёт)
    const streams = g.videos.filter((it) => (it.kind === 'hls' || it.kind === 'dash') && !isBlocked(it) && !it.live);
    if (ytdlp?.ok && !pageYtdlp && streams.length) {
      menu.append(h('div', { class: 'opt-title' }, t('sectionYtdlpMp4')));
      const seen = new Set();
      for (const it of streams) {
        const key = it.height || it.label;
        if (seen.has(key)) continue;
        seen.add(key);
        const opt = {
          label: it.label || (it.height ? `${it.height}p` : t('video')),
          meta: itemMeta(it).join(' · '),
          format: it.height ? { height: it.height } : null,
        };
        menu.append(ytOptionRow('', opt, false, false, (btn) => startYtdlpMsg(
          { cmd: 'ytdlpUrl', tabId, source: 'item', itemId: it.id, format: opt.format, audioOnly: false }, btn, opt.label)));
      }
    }
  }

  const caret = h('button', {
    class: 'btn caret',
    title: t('chooseQuality'),
    'aria-label': t('chooseQuality'),
    'aria-expanded': open ? 'true' : 'false',
    onclick: () => {
      const nowOpen = menu.hidden;
      menu.hidden = !nowOpen;
      caret.setAttribute('aria-expanded', String(nowOpen));
      card.classList.toggle('open', nowOpen);
      if (nowOpen) openMenus.add(g.key);
      else openMenus.delete(g.key);
    },
  }, h('span', { html: '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="m7 10 5 5 5-5H7Z"/></svg>', style: 'display:inline-flex' }));

  // музыкальный сайт (YouTube Music): главная кнопка качает трек — лучший звук с тегами
  const ytTrack = yt && musicPage ? yt.audios[0] || null : null;
  const track = groupTrack(g);
  const isTrack = !!track || (!g.videos.length && g.audios.length > 0);
  const main = ytTrack
    ? h('button', {
      class: 'btn main',
      title: t('mainTrackTitle', ytTrack.label),
      onclick: (e) => startYtdlp(ytVideoId, true, e.currentTarget, ytTrack.format, ytTrack.label),
    }, icon('download'), t('downloadTrack'), h('span', { class: 'main-q' }, ytTrack.codec || ''))
    : yt
    ? h('button', {
      class: 'btn main',
      title: t('mainYtdlpTitle', yt.auto ? [yt.auto.label, yt.auto.codec].filter(Boolean).join(' · ') : t('labelBest')),
      onclick: (e) => startYtdlp(ytVideoId, false, e.currentTarget, yt.auto?.format || null, yt.auto?.label || ''),
    }, icon('download'), t('download'), h('span', { class: 'main-q' }, yt.auto?.label || 'yt-dlp'))
    : h('button', {
      class: 'btn main',
      disabled: !auto || null,
      title: auto ? t('autoPickTitle', [auto.label, codecName(auto.codecs), auto.kind.toUpperCase()].filter(Boolean).join(' · ')) : t('unavailable'),
      onclick: (e) => auto && startItem(auto, e.currentTarget),
    }, icon(auto?.live ? 'record' : 'download'),
    auto?.live ? t('record') : isTrack ? t('downloadTrack') : t('download'),
    auto?.label && !auto.live && !isTrack && h('span', { class: 'main-q' }, auto.label));

  const title = (track && trackName(track)) || (g.yt ? (g.items[0]?.ytTitle || name) : name);

  const card = h('div', { class: `vgroup${open ? ' open' : ''}${g.drm && !ytVideoId ? ' disabled' : ''}` },
    h('div', { class: 'vhead' },
      h('div', { class: 'vinfo' },
        h('div', { class: 'vtitle', title }, title),
        h('div', { class: 'vfacts' },
          ...g.kinds.map((k) => kindBadge(k, g.items.find((i) => i.kind === k)?.ext)),
          g.live && h('span', { class: 'badge live' }, '● live'),
          g.drm && h('span', { class: 'badge drm' }, 'DRM'),
          isTrack && h('span', { class: 'badge track' }, t('badgeTrack')),
          h('span', {}, [track?.album, ...facts].filter(Boolean).join(' · '))),
        note && h('div', { class: 'vnote' }, note)),
      h('div', { class: 'split' }, main, caret)),
    menu);
  return card;
}

// ------------------------------------------------------------------ yt-dlp на других сайтах

let pageYtdlp = null; // варианты yt-dlp для страницы (Rutube и т.п.), если сайт ему знаком
let musicPage = false; // музыкальный сайт: главная кнопка качает трек (звук)

/** «Исполнитель - Название» (как имя файла в фоне). */
function trackName(track) {
  if (!track?.title) return '';
  return track.artist && !track.title.includes(track.artist) ? `${track.artist} - ${track.title}` : track.title;
}

/** Трек группы: у всех её вариантов один и тот же трек из Media Session. */
function groupTrack(g) {
  const first = g.items[0]?.track;
  return first?.title && g.items.every((i) => i.track?.at === first.at) ? first : null;
}

/** Карточка «yt-dlp» для страницы: MP4 любого размера, собранный помощником на компьютере. */
function pageYtdlpCard(pf, pageTitle) {
  const opts = pageYtdlp;
  const key = 'page-ytdlp';
  const start = (opt, audioOnly) => (btn) => startYtdlpMsg(
    { cmd: 'ytdlpUrl', tabId, source: 'page', format: opt?.format || null, audioOnly }, btn, opt?.label || '');
  const auto = ytAutoOption(opts.videos);
  const facts = [];
  if (pf.duration) facts.push(formatDuration(pf.duration));
  if (opts.videos[0]) facts.push(t('upTo', opts.videos[0].label));
  facts.push(tn('variants', opts.videos.length + opts.audios.length));

  const open = openMenus.has(key);
  const menu = h('div', { class: 'vmenu', hidden: !open || null });
  if (opts.videos.length) {
    menu.append(h('div', { class: 'opt-title' }, t('sectionVideo')));
    opts.videos.forEach((o) => menu.append(ytOptionRow('', o, false, o === auto, start(o, false))));
  }
  if (opts.audios.length) {
    menu.append(h('div', { class: 'opt-title' }, t('sectionAudio')));
    opts.audios.forEach((o) => menu.append(ytOptionRow('', o, true, false, start(o, true))));
  }
  const card = h('div', { class: `vgroup${open ? ' open' : ''}` });
  const caret = h('button', {
    class: 'btn caret', title: t('chooseQuality'), 'aria-label': t('chooseQuality'), 'aria-expanded': open ? 'true' : 'false',
    onclick: () => {
      const nowOpen = menu.hidden;
      menu.hidden = !nowOpen;
      caret.setAttribute('aria-expanded', String(nowOpen));
      card.classList.toggle('open', nowOpen);
      if (nowOpen) openMenus.add(key);
      else openMenus.delete(key);
    },
  }, h('span', { html: '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="m7 10 5 5 5-5H7Z"/></svg>', style: 'display:inline-flex' }));
  const bestAudio = opts.audios[0] || null;
  const main = musicPage && (bestAudio || !opts.videos.length)
    ? h('button', {
      class: 'btn main',
      title: t('mainTrackTitle', bestAudio?.label || t('labelBest')),
      onclick: (e) => start(bestAudio, true)(e.currentTarget),
    }, icon('download'), t('downloadTrack'), h('span', { class: 'main-q' }, bestAudio?.codec || 'yt-dlp'))
    : h('button', {
      class: 'btn main',
      title: t('mainYtdlpTitle', auto ? [auto.label, auto.codec].filter(Boolean).join(' · ') : t('labelBest')),
      onclick: (e) => start(auto, false)(e.currentTarget),
    }, icon('download'), t('download'), h('span', { class: 'main-q' }, auto?.label || 'yt-dlp'));
  const title = pf.title || pageTitle || t('videoTitle');
  card.append(
    h('div', { class: 'vhead' },
      h('div', { class: 'vinfo' },
        h('div', { class: 'vtitle', title }, title),
        h('div', { class: 'vfacts' }, h('span', { class: 'badge ytdlp' }, 'yt-dlp'), h('span', {}, facts.join(' · '))),
        h('div', { class: 'vnote' }, t('pageYtdlpNote'))),
      h('div', { class: 'split' }, main, caret)),
    menu);
  return card;
}

function renderMedia(st) {
  const items = st.items || [];
  const groups = buildGroups(items);
  const pf = st.pageFormats;
  pageYtdlp = null;
  if (ytdlp?.ok && pf?.status === 'ok') {
    const opts = ytOptionsFromYtdlp(pf.list || [], pf.duration);
    if (opts.videos.length || opts.audios.length) pageYtdlp = opts;
  }
  $('#count-media').textContent = (groups.length + (pageYtdlp ? 1 : 0)) || '';
  musicPage = !!st.tab?.music;
  const sig = JSON.stringify([items.map((i) => [i.id, i.label, i.size, i.duration, i.estSize, i.track?.at]), st.tab?.title, st.tab?.thumb,
    st.tab?.track?.at, musicPage, settings.autoMaxHeight, settings.preferCodec, ytdlp,
    Object.entries(ytFormats).map(([id, f]) => [id, f.status, f.list.length, f.error]),
    pf && [pf.status, pf.list?.length, pf.title, pf.duration]]);
  if (sig === lastItemsSig) return;
  lastItemsSig = sig;

  const info = $('#page-info');
  info.replaceChildren();
  if (st.tab?.title && items.length) {
    // на музыкальном сайте показываем, что играет: обложку и «Исполнитель - Трек»
    const tr = st.tab.track;
    const thumb = (tr?.artwork && /^https?:/.test(tr.artwork) && tr.artwork) || st.tab.thumb;
    const text = trackName(tr) || st.tab.title;
    if (thumb && /^https?:/.test(thumb)) info.append(h('img', { src: thumb, alt: '' }));
    info.append(h('span', { class: 't', title: text }, text));
  }

  const list = $('#media-list');
  list.replaceChildren();
  $('#media-empty').hidden = items.length > 0;
  if (pageYtdlp) list.append(pageYtdlpCard(pf, st.tab?.title));
  groups.forEach((g, i) => list.append(groupCard(g, i, groups.length, st.tab?.title)));
}

// ------------------------------------------------------------------ загрузки

const STATUS_KEY = {
  queued: 'statusQueued',
  paused: 'statusPaused',
  running: 'statusRunning',
  muxing: 'statusMuxing',
  saving: 'statusSaving',
  done: 'statusDone',
  error: 'statusError',
  cancelled: 'statusCancelled',
};

const jobEls = new Map();

function jobCard(job) {
  const els = {
    name: h('div', { class: 'name', title: job.title }, job.title),
    bar: h('div', { class: 'bar' }, h('i')),
    status: h('div', { class: 'status' }, h('span'), h('span')),
    foot: h('div', { class: 'foot' }),
    pause: h('button', { class: 'btn ghost', hidden: true }),
    close: h('button', { class: 'btn ghost', title: t('cancel'), 'aria-label': t('cancel') }, icon('close')),
  };
  els.root = h('div', { class: 'card job' }, h('div', { class: 'head' }, els.name, els.pause, els.close), els.bar, els.status, els.foot);
  els.pause.addEventListener('click', async () => {
    const j = els.job;
    try {
      await send({ cmd: j.status === 'paused' ? 'resume' : 'pause', jobId: j.id });
    } catch (err) {
      toast(err.message);
    }
    refresh();
  });
  els.close.addEventListener('click', async () => {
    const j = els.job;
    try {
      if (['done', 'error', 'cancelled'].includes(j.status)) await send({ cmd: 'removeJob', jobId: j.id });
      else await send({ cmd: 'cancel', jobId: j.id });
    } catch (err) {
      toast(err.message);
    }
    refresh();
  });
  return els;
}

function updateJob(els, job) {
  els.job = job;
  const p = job.progress || {};
  const active = ['queued', 'paused', 'running', 'muxing', 'saving'].includes(job.status);

  // скорость
  const now = Date.now();
  const sp = speed.get(job.id);
  if (sp && p.bytes > sp.bytes && now - sp.t > 400) {
    const bps = ((p.bytes - sp.bytes) * 1000) / (now - sp.t);
    speed.set(job.id, { bytes: p.bytes, t: now, bps: sp.bps ? sp.bps * 0.6 + bps * 0.4 : bps });
  } else if (!sp) speed.set(job.id, { bytes: p.bytes || 0, t: now, bps: 0 });
  const bps = speed.get(job.id)?.bps || 0;

  let pct = null;
  if (job.status === 'done') pct = 100;
  else if (p.total > 1) pct = (p.done / p.total) * 100;
  else if (p.estBytes > 0 && p.bytes) pct = Math.min(99, (p.bytes / p.estBytes) * 100);

  const indeterminate = active && (job.status === 'muxing' || job.status === 'saving' || p.live || (pct == null && job.status === 'running'));
  els.bar.className = `bar${indeterminate ? ' indeterminate' : ''}${p.live ? ' live' : ''}${job.status === 'paused' ? ' paused' : ''}`;
  els.bar.firstChild.style.width = `${pct ?? 0}%`;
  els.bar.hidden = !active && job.status !== 'done';

  const [left, right] = els.status.children;
  els.status.className = `status${job.status === 'error' ? ' error' : ''}${job.status === 'done' ? ' done' : ''}`;
  let l = STATUS_KEY[job.status] ? t(STATUS_KEY[job.status]) : job.status;
  if (job.status === 'running') {
    if (p.live) l = t('statusRecording', formatDuration(p.duration) || '0:00');
    else if (p.total > 1) l = t('statusProgress', p.done, p.total);
    if (job.label) l += ` · ${job.label}`;
  }
  if (job.status === 'paused' || job.status === 'queued') {
    if (p.total > 1 && p.done) l += ` · ${p.done}/${p.total}`;
    if (job.label) l += ` · ${job.label}`;
  }
  if (job.status === 'error') l = job.error || t('statusError');
  if (job.status === 'done') {
    const size = (job.files || []).reduce((s, f) => s + (f.size || 0), 0) || p.bytes;
    l = `${t('statusDone')}${size ? ' · ' + formatBytes(size) : ''}${job.files?.length ? ' · ' + job.files.map((f) => f.ext.toUpperCase()).join(' + ') : ''}`;
  }
  left.textContent = l;
  if (job.status !== 'running') speed.delete(job.id); // после паузы скорость считается заново
  right.textContent = job.status === 'running'
    ? [formatBytes(p.bytes), bps > 1024 ? t('perSecond', formatBytes(bps)) : '', pct != null && !p.live ? `${Math.floor(pct)}%` : ''].filter(Boolean).join(' · ')
    : ['paused', 'queued'].includes(job.status) && p.bytes
      ? [formatBytes(p.bytes), pct != null ? `${Math.floor(pct)}%` : ''].filter(Boolean).join(' · ')
      : '';

  // пауза / продолжить
  const pauseKind = job.status === 'paused' ? 'resume' : job.canPause ? 'pause' : '';
  els.pause.hidden = !pauseKind;
  if (pauseKind && els.pauseKind !== pauseKind) {
    els.pauseKind = pauseKind;
    const label = t(pauseKind === 'resume' ? 'resume' : 'pause');
    els.pause.title = label;
    els.pause.setAttribute('aria-label', label);
    els.pause.replaceChildren(icon(pauseKind === 'resume' ? 'play' : 'pause'));
  }

  els.close.title = active ? t('cancel') : t('removeFromList');
  els.close.setAttribute('aria-label', els.close.title);

  // кнопки внизу
  const want = job.status === 'running' && p.live ? 'stop' : job.status === 'done' ? 'show' : '';
  if (els.footKind !== want) {
    els.footKind = want;
    els.foot.replaceChildren();
    if (want === 'stop') {
      els.foot.append(h('button', {
        class: 'btn small danger',
        onclick: async () => {
          try {
            await send({ cmd: 'stopLive', jobId: job.id });
            toast(t('stoppingToast'));
          } catch (err) {
            toast(err.message);
          }
        },
      }, icon('stop'), t('stopAndSave')));
    } else if (want === 'show') {
      els.foot.append(h('button', {
        class: 'btn small ghost',
        onclick: () => send({ cmd: 'showFile', jobId: job.id }).catch((err) => toast(err.message)),
      }, icon('folder'), t('showInFolder')));
    }
  }
}

function renderJobs(st) {
  const jobs = st.jobs || [];
  const activeCount = jobs.filter((j) => ['queued', 'paused', 'running', 'muxing', 'saving'].includes(j.status)).length;
  $('#count-jobs').textContent = activeCount || '';
  $('#jobs-empty').hidden = jobs.length > 0;
  const list = $('#jobs-list');
  const ids = new Set(jobs.map((j) => j.id));
  for (const [id, els] of jobEls) {
    if (!ids.has(id)) {
      els.root.remove();
      jobEls.delete(id);
    }
  }
  jobs.forEach((job, idx) => {
    let els = jobEls.get(job.id);
    if (!els) {
      els = jobCard(job);
      jobEls.set(job.id, els);
    }
    updateJob(els, job);
    if (list.children[idx] !== els.root) list.insertBefore(els.root, list.children[idx] || null);
  });
}

$('#clear-finished').addEventListener('click', async () => {
  await send({ cmd: 'clearFinished' });
  refresh();
});

// ------------------------------------------------------------------ настройки

const form = $('#settings');
function fillSettings(s) {
  for (const el of form.elements) {
    if (!el.name || document.activeElement === el) continue;
    if (el.type === 'checkbox') el.checked = !!s[el.name];
    else el.value = s[el.name] ?? '';
  }
}
form.addEventListener('change', async () => {
  const s = { ...settings };
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') s[el.name] = el.checked;
    else if (el.type === 'number') s[el.name] = Math.max(Number(el.min || 0), Number(el.value) || 0);
    else s[el.name] = el.value.trim();
  }
  s.concurrency = Math.min(16, Math.max(1, s.concurrency || 6));
  s.maxJobs = Math.min(50, Math.max(1, s.maxJobs || 5));
  try {
    const r = await send({ cmd: 'saveSettings', settings: s });
    settings = r.settings;
    ensureLang();
    refresh();
    toast(t('settingsSaved'));
  } catch (err) {
    toast(t('settingsSaveFailed', err.message));
  }
});
form.addEventListener('submit', (e) => e.preventDefault());

// папка для yt-dlp выбирается диалогом Windows через хост, а не полем формы
function renderFolder() {
  const sub = settings.subfolder ? `\\${settings.subfolder}` : '';
  const text = settings.ytdlpDir || t('defaultFolder', `${t('downloadsFolder')}${sub}`);
  const el = $('#ytdlp-dir');
  if (el.textContent !== text) {
    el.textContent = text;
    el.title = text;
  }
  $('#reset-dir').hidden = !settings.ytdlpDir;
}

$('#pick-dir').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  toast(t('openingPicker'));
  try {
    // окно Windows заберёт фокус, и попап может закрыться — выбор всё равно сохранит фон
    const r = await send({ cmd: 'pickFolder' });
    settings = r.settings || settings;
    renderFolder();
    toast(r.path ? t('folderSaved') : t('folderUnchanged'));
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$('#reset-dir').addEventListener('click', async () => {
  try {
    const r = await send({ cmd: 'saveSettings', settings: { ...settings, ytdlpDir: '' } });
    settings = r.settings;
    renderFolder();
    toast(t('folderReset'));
  } catch (err) {
    toast(err.message);
  }
});

// ------------------------------------------------------------------ локализация

let uiLang = '';

/** Подставляет тексты в разметку по атрибутам data-i18n*, заполняет список языков. */
function applyI18n() {
  document.documentElement.lang = lang();
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n, el.dataset.i18nArg);
  for (const el of document.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
  for (const el of document.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', t(el.dataset.i18nAria));

  const sel = $('#lang-select');
  const value = sel.value || settings.lang || 'auto';
  sel.replaceChildren(
    h('option', { value: 'auto' }, t('langAuto')),
    ...Object.keys(LANGS).map((code) => h('option', { value: code }, LANG_NAMES[code] || code)),
  );
  sel.value = value;

  // «Горячая клавиша: Alt+Shift+V. Изменить её можно на странице …» с разметкой kbd/code
  const keys = h('span', {}, h('kbd', {}, 'Alt'), '+', h('kbd', {}, 'Shift'), '+', h('kbd', {}, 'V'));
  const page = h('code', {}, 'brave://extensions/shortcuts');
  $('#hotkey-hint').replaceChildren(...t('hotkeyHint', '\u0001', '\u0002').split(/(\u0001|\u0002)/)
    .map((part) => (part === '\u0001' ? keys : part === '\u0002' ? page : part)));
}

/** Язык из настроек: при смене всё перерисовывается. */
function ensureLang() {
  const next = setLang(settings.lang);
  if (next === uiLang) return;
  uiLang = next;
  applyI18n();
  lastItemsSig = '';
  for (const els of jobEls.values()) els.root.remove();
  jobEls.clear();
}

// ------------------------------------------------------------------ цикл обновления

let firstRender = true;
async function refresh() {
  try {
    const r = await send({ cmd: 'getState', tabId });
    settings = r.settings;
    ensureLang();
    ytdlp = r.state.ytdlp || null;
    ytFormats = r.state.ytFormats || {};
    renderFolder();
    renderMedia(r.state);
    renderJobs(r.state);
    if (firstRender) {
      firstRender = false;
      fillSettings(settings);
      const hasActive = r.state.jobs.some((j) => ['running', 'muxing', 'saving'].includes(j.status));
      if (!r.state.items.length && hasActive) selectTab('jobs');
    }
  } catch (e) {
    console.warn(e);
  }
}

(async () => {
  // тексты сразу (язык браузера), чтобы окно не было пустым до первого ответа фона
  uiLang = setLang('auto');
  applyI18n();
  // popup.html?tab=123 — можно открыть попап как страницу для конкретной вкладки
  const forced = Number(new URLSearchParams(location.search).get('tab'));
  if (forced) tabId = forced;
  else {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab?.id ?? -1;
  }
  await refresh();
  setInterval(refresh, 700);
})();
