// YouTube: разбор данных плеера (ytInitialPlayerResponse), ссылок googlevideo
// и сборка вариантов загрузки. Чистый модуль без chrome API — тестируется в Node.

import { t } from './i18n.js';

const AUDIO_CODECS = new Set(['AAC', 'Opus', 'AC3', 'E-AC3', 'FLAC', 'Vorbis']);

/** Ограничение на число форматов, которые запрашиваем у страницы. */
export const MAX_FORMATS = 80;

export function isYoutubeUrl(url) {
  try {
    return /(^|\.)youtube(-nocookie)?\.com$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Идентификатор ролика из ссылки вида /watch?v=ID, /shorts/ID, youtu.be/ID. */
export function youtubeIdFromUrl(url) {
  try {
    const u = new URL(url);
    const v = u.searchParams.get('v');
    if (v) return v;
    const m = /\/(?:shorts|embed|live|v)\/([\w-]{6,})/.exec(u.pathname);
    if (m) return m[1];
    if (/youtu\.be$/i.test(u.hostname)) return u.pathname.slice(1).split('/')[0] || '';
  } catch {
    /* не ссылка */
  }
  return '';
}

export function isAudioCodec(name) {
  return AUDIO_CODECS.has(name);
}

/** Имя семейства кодеков по строке codecs из mimeType. */
export function codecFamily(codecs) {
  const c = String(codecs || '').toLowerCase();
  if (/^avc/.test(c)) return 'H.264';
  if (/^hev|^hvc/.test(c)) return 'H.265';
  if (/^vp09|^vp9/.test(c)) return 'VP9';
  if (/^vp8/.test(c)) return 'VP8';
  if (/^av01/.test(c)) return 'AV1';
  if (/^mp4a/.test(c)) return 'AAC';
  if (/^opus/.test(c)) return 'Opus';
  if (/^ac-3/.test(c)) return 'AC3';
  if (/^ec-3/.test(c)) return 'E-AC3';
  if (/^flac/.test(c)) return 'FLAC';
  if (/^vorbis/.test(c)) return 'Vorbis';
  return '';
}

/** Контейнер дорожки для сборки через ffmpeg. */
export function ytContainerFor(mime) {
  return /webm/i.test(mime || '') ? 'webm' : 'mp4';
}

const plainMime = (mime) => String(mime || '').split(';')[0].trim().toLowerCase();

function codecsOf(mime) {
  const m = /codecs\s*=\s*"?([^";]+)"?/i.exec(String(mime || ''));
  return m ? m[1].trim() : '';
}

function where(url) {
  try {
    const u = new URL(url);
    return /(^|\.)googlevideo\.com$/i.test(u.hostname) && /\/videoplayback\b/.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * Убирает из подписанной ссылки googlevideo параметры диапазона и режима SABR,
 * не перекодируя остальные (перекодирование ломает подпись и даёт 403).
 */
export function stripYtRangeParams(url) {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const head = url.slice(0, q);
  const kept = url
    .slice(q + 1)
    .split('&')
    .filter((part) => part && !/^(range|rn|rbuf|ump|srfvp)=/i.test(part));
  return kept.length ? `${head}?${kept.join('&')}` : head;
}

/** Параметр id подписанной ссылки googlevideo (это не videoId ролика, а внутренний ключ). */
export function gvIdOf(url) {
  try {
    return new URL(url).searchParams.get('id') || '';
  } catch {
    return '';
  }
}

/**
 * Разбирает перехваченный запрос к googlevideo.
 * Возвращает { gvId, itag, url, size, dur, mime } или null.
 * gvId — параметр id ссылки: он у googlevideo свой (вида «o-AB…») и с videoId ролика
 * не совпадает, поэтому привязка к ролику идёт по gvId из данных плеера, clen и dur.
 * Запросы SABR (POST + ump=1) для скачивания по Range не подходят — пропускаем.
 */
export function ytStreamInfo(url) {
  if (!where(url)) return null;
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const p = u.searchParams;
  if (p.get('ump') === '1' || p.get('srfvp') === '1') return null;
  const itag = Number(p.get('itag'));
  const gvId = p.get('id') || '';
  if (!itag || !gvId) return null;
  const mime = plainMime(p.get('mime'));
  return {
    gvId,
    itag,
    url: stripYtRangeParams(url),
    size: Number(p.get('clen')) || 0,
    dur: Number(p.get('dur')) || 0,
    mime,
  };
}

/**
 * Принадлежит ли перехваченная дорожка (ytStreamInfo) ролику meta (parseYtPlayerResponse).
 * Возвращает 'id' (совпал gvId — надёжно), 'size' (совпал clen), 'dur' (совпала длительность)
 * или '' — дорожка чужая (например, реклама с тем же itag).
 */
export function ytStreamMatch(meta, info) {
  if (!meta || !info || meta.live) return '';
  if (info.gvId && (info.gvId === meta.videoId || meta.gvIds?.includes(info.gvId))) return 'id';
  const f = meta.formats.find((x) => x.itag === info.itag);
  if (!f) return '';
  if (info.size && f.size) return info.size === f.size ? 'size' : '';
  const dur = f.durationMs ? f.durationMs / 1000 : meta.duration;
  if (info.dur && dur) return Math.abs(info.dur - dur) <= 1.5 ? 'dur' : '';
  return '';
}

function normalizeFormat(f, progressive) {
  const mime = plainMime(f.mime || f.mimeType);
  const itag = Number(f.itag);
  if (!itag || !/^(video|audio)\//.test(mime)) return null;
  const url = typeof f.url === 'string' && /^https?:/i.test(f.url) ? f.url.replace(/^http:/i, 'https:') : '';
  return {
    itag,
    type: mime.startsWith('audio/') ? 'audio' : 'video',
    mime,
    codecs: f.codecs || codecsOf(f.mimeType || f.mime),
    url,
    gvId: typeof f.gvId === 'string' && f.gvId ? f.gvId : url ? gvIdOf(url) : '',
    durationMs: Number(f.approxDurationMs) || 0,
    bitrate: Number(f.bitrate) || 0,
    width: Number(f.width) || 0,
    height: Number(f.height) || 0,
    fps: Number(f.fps) || 0,
    size: Number(f.contentLength ?? f.size) || 0,
    quality: f.qualityLabel || f.quality || '',
    audioQuality: f.audioQuality || '',
    progressive: !!progressive || (!!f.audioQuality && !!f.qualityLabel),
  };
}

function bestThumb(thumbnail) {
  const list = thumbnail?.thumbnails;
  if (!Array.isArray(list) || !list.length) return '';
  return [...list].sort((a, b) => (b.width || 0) - (a.width || 0))[0]?.url || '';
}

/**
 * Приводит данные плеера (сырые или сокращённые страницей) к общему виду:
 * { videoId, title, author, duration, live, thumb, hlsUrl, dashUrl, formats[] }.
 */
export function parseYtPlayerResponse(pr) {
  const sd = pr?.streamingData;
  if (!sd) return null;
  const vd = pr.videoDetails || {};
  const formats = [];
  const seen = new Set();
  for (const [list, progressive] of [[sd.formats, true], [sd.adaptiveFormats, false]]) {
    for (const raw of Array.isArray(list) ? list : []) {
      const f = normalizeFormat(raw, progressive);
      if (!f || seen.has(f.itag)) continue;
      seen.add(f.itag);
      formats.push(f);
      if (formats.length >= MAX_FORMATS) break;
    }
  }
  const videoId = String(vd.videoId || pr.videoId || '');
  const live = !!vd.isLive || !!pr.playabilityStatus?.liveStreamability;
  const hlsUrl = sd.hlsManifestUrl || pr.hlsManifestUrl || '';
  // у эфира может не быть ни форматов, ни HLS-манифеста (SABR) — такой ролик
  // всё равно нужно показать, чтобы было понятно, почему запись недоступна
  if (!formats.length && !hlsUrl && !(live && videoId)) return null;
  return {
    videoId,
    title: vd.title || '',
    author: vd.author || '',
    duration: Number(vd.lengthSeconds) || 0,
    live,
    thumb: bestThumb(vd.thumbnail),
    hlsUrl,
    dashUrl: sd.dashManifestUrl || '',
    gvIds: [...new Set(formats.map((f) => f.gvId).filter(Boolean))],
    // плеер получает адаптивные форматы через SABR — их ссылок не будет ни в данных,
    // ни в перехваченных запросах (yt-page.js передаёт флаг sabr, сырой ответ — serverAbrStreamingUrl)
    sabr: !!sd.sabr || !!sd.serverAbrStreamingUrl,
    formats,
  };
}

const audioRank = (f) => {
  const name = codecFamily(f.codecs);
  if (name === 'AAC') return 0;
  if (name === 'Opus') return 1;
  return 2;
};

const kbps = (bitrate) => (bitrate ? t('kbps', Math.round(bitrate / 1000)) : '');

function audioLabel(f) {
  return [codecFamily(f.codecs) || plainMime(f.mime), kbps(f.bitrate)].filter(Boolean).join(' ');
}

/**
 * Собирает варианты скачивания для одного ролика YouTube.
 * observed: { [itag]: { url, size, mime } } — подписанные ссылки, перехваченные из плеера
 * (они уже содержат рабочую подпись и параметр n).
 * Вариант без ссылки получает needsPlay: true — его можно скачать, только включив
 * это качество в плеере YouTube.
 */
export function buildYtItems(meta, observed = {}) {
  if (!meta || meta.live) return [];

  const resolve = (f) => {
    const ob = observed[f.itag];
    return {
      url: ob?.url || f.url || '',
      size: ob?.size || f.size || 0,
      mime: ob?.mime || f.mime,
      fromPlayer: !!f.url,
    };
  };

  const audios = meta.formats
    .filter((f) => f.type === 'audio')
    .map((f) => ({ f, ...resolve(f) }))
    .sort((a, b) => audioRank(a.f) - audioRank(b.f) || b.f.bitrate - a.f.bitrate);
  const companion = audios.find((a) => a.url) || null;

  const items = [];
  const seen = new Set();
  const videos = meta.formats
    .filter((f) => f.type === 'video')
    .map((f) => ({ f, ...resolve(f) }))
    .sort((a, b) => b.f.height - a.f.height || b.f.bitrate - a.f.bitrate);

  for (const v of videos) {
    const muxed = v.f.progressive;
    // адаптивное видео без аудиодорожки показываем как недоступное,
    // пока плеер не запросит звук — иначе качество просто исчезнет из списка
    const withAudio = !muxed && companion;
    const needsPlay = !v.url || (!muxed && !companion);
    const key = [
      muxed ? 'muxed' : 'video',
      v.f.height,
      v.f.fps > 31 ? Math.round(v.f.fps) : 0,
      codecFamily(v.f.codecs),
      v.f.mime,
    ].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      itag: v.f.itag,
      url: v.url,
      mime: v.mime,
      size: v.size,
      estSize: v.size && !withAudio ? v.size : withAudio ? v.size + companion.size : 0,
      mediaType: 'video',
      width: v.f.width,
      height: v.f.height,
      fps: v.f.fps,
      bandwidth: v.f.bitrate,
      codecs: v.f.codecs,
      muxed,
      label: v.f.quality || (v.f.height ? `${v.f.height}p` : ''),
      needsPlay,
      audioItag: withAudio ? companion.f.itag : 0,
      audioUrl: withAudio ? companion.url : '',
      audioSize: withAudio ? companion.size : 0,
      audioMime: withAudio ? companion.mime : '',
      audioName: withAudio ? audioLabel(companion.f) : '',
    });
  }

  const audioSeen = new Set();
  for (const a of audios) {
    const family = codecFamily(a.f.codecs) || a.f.mime;
    if (audioSeen.has(family)) continue;
    audioSeen.add(family);
    items.push({
      itag: a.f.itag,
      url: a.url,
      mime: a.mime,
      size: a.size,
      estSize: a.size,
      mediaType: 'audio',
      bandwidth: a.f.bitrate,
      codecs: a.f.codecs,
      label: `${t('audio')} · ${audioLabel(a.f)}`.trim(),
      needsPlay: !a.url,
      audioOnly: true,
      muxed: false,
      height: 0,
    });
  }

  return items;
}
