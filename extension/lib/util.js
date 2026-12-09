// Общие утилиты (используются в service worker, offscreen-документе и попапе).
import { t } from './i18n.js';

export function resolveUrl(url, base) {
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}

/** Парсит ISO 8601 длительность (PT1H2M3.5S) в секунды. */
export function parseIsoDuration(str) {
  if (!str) return 0;
  const m = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(str.trim());
  if (!m) return 0;
  const [, y, mo, w, d, h, mi, s] = m.map((v) => (v ? parseFloat(v) : 0));
  return y * 31536000 + mo * 2592000 + w * 604800 + d * 86400 + h * 3600 + mi * 60 + s;
}

export function formatBytes(n) {
  if (n == null || !isFinite(n) || n <= 0) return '';
  const u = [t('unitB'), t('unitKB'), t('unitMB'), t('unitGB'), t('unitTB')];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}

export function formatDuration(sec) {
  if (!sec || !isFinite(sec)) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (x) => String(x).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Делает строку безопасной для имени файла (Windows/macOS/Linux). */
export function sanitizeFilename(name, maxLen = 150) {
  let s = String(name || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|~]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = '_' + s;
  // после обрезки на конце снова может оказаться точка/пробел — такое имя Windows и
  // chrome.downloads отвергают («Invalid filename»)
  // (режем по символам, а не по UTF-16: половинка эмодзи тоже ломает имя)
  if (s.length > maxLen) s = [...s].slice(0, maxLen).join('').replace(/[. ]+$/, '');
  return s || 'video';
}

export function qualityLabel({ width, height, bandwidth, audioOnly }) {
  if (audioOnly) return bandwidth ? `${t('audio')} ${t('kbps', Math.round(bandwidth / 1000))}` : t('audio');
  if (height) {
    const h = width && height > width ? width : height; // вертикальное видео
    const std = [144, 240, 360, 480, 540, 576, 720, 1080, 1440, 2160, 4320];
    const near = std.find((x) => Math.abs(x - h) <= Math.max(8, x * 0.04));
    return `${near || h}p`;
  }
  if (bandwidth) return t('kbps', Math.round(bandwidth / 1000));
  return '';
}

export const MEDIA_EXTENSIONS = {
  mp4: 'video', m4v: 'video', webm: 'video', mov: 'video', mkv: 'video', flv: 'video',
  ogv: 'video', '3gp': 'video', avi: 'video', wmv: 'video',
  mp3: 'audio', m4a: 'audio', aac: 'audio', ogg: 'audio', oga: 'audio', opus: 'audio',
  wav: 'audio', flac: 'audio', weba: 'audio',
};

export function extFromUrl(url) {
  try {
    const p = new URL(url).pathname;
    const m = /\.([a-z0-9]{2,5})$/i.exec(p);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

export function extFromMime(mime) {
  mime = (mime || '').split(';')[0].trim().toLowerCase();
  const map = {
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv',
    'video/x-flv': 'flv', 'video/ogg': 'ogv', 'video/3gpp': '3gp', 'video/x-msvideo': 'avi',
    'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
    'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/webm': 'weba', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
    'audio/flac': 'flac',
  };
  return map[mime] || '';
}

/** Ключ для дедупликации: URL без фрагмента и параметров диапазона. */
export function dedupeKey(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    for (const k of ['range', 'bytes', 'rbuf', 'rn', 'bytestart', 'byteend', '_', 'nocache']) u.searchParams.delete(k);
    return u.href;
  } catch {
    return url;
  }
}

export function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const abortError = () => signal.reason || new DOMException('Aborted', 'AbortError');
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    // слушатель снимаем по таймеру: иначе за долгую запись эфира их копятся тысячи
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
