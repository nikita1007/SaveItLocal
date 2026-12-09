// Парсер HLS (m3u8): мастер-плейлисты и медиаплейлисты.
import { resolveUrl } from './util.js';
import { t } from './i18n.js';

export function parseAttrList(str) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
  let m;
  while ((m = re.exec(str))) {
    let v = m[2];
    if (v.startsWith('"')) v = v.slice(1, -1);
    out[m[1].toUpperCase()] = v;
  }
  return out;
}

function parseByteRange(str, prevEnd) {
  const [len, off] = str.split('@');
  const length = parseInt(len, 10);
  const offset = off != null ? parseInt(off, 10) : prevEnd || 0;
  return { offset, length };
}

export function isMasterPlaylist(text) {
  return /#EXT-X-STREAM-INF/i.test(text);
}

/**
 * Возвращает:
 *  { type: 'master', variants: [...], audio: [...], drm }
 *  { type: 'media', segments: [...], duration, live, targetDuration, mediaSequence, drm, fmp4 }
 */
export function parseM3U8(text, baseUrl) {
  if (!/^﻿?#EXTM3U/.test(text.trimStart())) throw new Error(t('notM3u8'));
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return isMasterPlaylist(text) ? parseMaster(lines, baseUrl) : parseMedia(lines, baseUrl);
}

function isDrmKey(attrs) {
  const method = (attrs.METHOD || '').toUpperCase();
  if (method === 'NONE' || !method) return false;
  if (method !== 'AES-128') return true; // SAMPLE-AES, SAMPLE-AES-CTR, ...
  const fmt = (attrs.KEYFORMAT || 'identity').toLowerCase();
  return fmt !== 'identity';
}

function parseMaster(lines, baseUrl) {
  const variants = [];
  const audio = [];
  const subtitles = [];
  let drm = false;
  let pending = null;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pending = parseAttrList(line.slice(18));
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrList(line.slice(13));
      const entry = {
        type: (a.TYPE || '').toUpperCase(),
        groupId: a['GROUP-ID'] || '',
        name: a.NAME || '',
        language: a.LANGUAGE || '',
        default: a.DEFAULT === 'YES',
        autoselect: a.AUTOSELECT === 'YES',
        channels: a.CHANNELS || '',
        url: a.URI ? resolveUrl(a.URI, baseUrl) : null,
      };
      if (entry.type === 'AUDIO') audio.push(entry);
      else if (entry.type === 'SUBTITLES') subtitles.push(entry);
    } else if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      if (isDrmKey(parseAttrList(line.slice(19)))) drm = true;
    } else if (!line.startsWith('#') && pending) {
      const res = (pending.RESOLUTION || '').split('x');
      variants.push({
        url: resolveUrl(line, baseUrl),
        bandwidth: parseInt(pending['AVERAGE-BANDWIDTH'] || pending.BANDWIDTH || '0', 10) || 0,
        width: parseInt(res[0], 10) || 0,
        height: parseInt(res[1], 10) || 0,
        codecs: pending.CODECS || '',
        frameRate: parseFloat(pending['FRAME-RATE'] || '0') || 0,
        audioGroup: pending.AUDIO || '',
        name: pending.NAME || '',
      });
      pending = null;
    }
  }
  return { type: 'master', variants, audio, subtitles, drm };
}

function parseMedia(lines, baseUrl) {
  const segments = [];
  let targetDuration = 0;
  let mediaSequence = 0;
  let endList = false;
  let playlistType = '';
  let key = null;
  let map = null;
  let drm = false;
  let fmp4 = false;
  let dur = 0;
  let byteRange = null;
  let lastRangeEnd = {}; // uri -> end
  let discontinuity = false;

  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      dur = parseFloat(line.slice(8)) || 0;
    } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = parseFloat(line.slice(22)) || 0;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.slice(22), 10) || 0;
    } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.slice(21).toUpperCase();
    } else if (line === '#EXT-X-ENDLIST') {
      endList = true;
    } else if (line === '#EXT-X-DISCONTINUITY') {
      discontinuity = true;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      byteRange = line.slice(17);
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrList(line.slice(11));
      const method = (a.METHOD || 'NONE').toUpperCase();
      if (isDrmKey(a)) drm = true;
      key = method === 'AES-128' && a.URI ? { method, url: resolveUrl(a.URI, baseUrl), iv: a.IV || null } : null;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrList(line.slice(11));
      const url = resolveUrl(a.URI, baseUrl);
      map = { url, range: a.BYTERANGE ? parseByteRange(a.BYTERANGE, 0) : null };
      fmp4 = true;
    } else if (!line.startsWith('#')) {
      const url = resolveUrl(line, baseUrl);
      let range = null;
      if (byteRange) {
        range = parseByteRange(byteRange, lastRangeEnd[url]);
        lastRangeEnd[url] = range.offset + range.length;
      }
      const seq = mediaSequence + segments.length;
      segments.push({ url, duration: dur, range, key, map, seq, discontinuity });
      dur = 0;
      byteRange = null;
      discontinuity = false;
    }
  }
  if (!fmp4 && segments.length && /\.(m4s|mp4|cmfv|cmfa)(\?|$)/i.test(segments[0].url)) fmp4 = true;
  const duration = segments.reduce((s, x) => s + x.duration, 0);
  const live = !endList && playlistType !== 'VOD';
  return { type: 'media', segments, duration, live, targetDuration, mediaSequence, drm, fmp4 };
}

/** IV для AES-128: явный или номер сегмента (big-endian, 16 байт). */
export function ivFor(segment) {
  const iv = new Uint8Array(16);
  if (segment.key?.iv) {
    let hex = segment.key.iv.replace(/^0x/i, '');
    hex = hex.padStart(32, '0');
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16);
  } else {
    let n = segment.seq;
    for (let i = 15; i >= 0 && n > 0; i--) {
      iv[i] = n & 0xff;
      n = Math.floor(n / 256);
    }
  }
  return iv;
}
