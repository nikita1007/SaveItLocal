// Движок загрузки потоков HLS/DASH и сборки итогового файла через libav (ffmpeg -c copy).
// Не зависит от API расширений: работает в offscreen-документе и в Node (для тестов).
import { parseM3U8, ivFor } from './hls.js';
import { parseMpd, collectTrack } from './dash.js';
import { sleep } from './util.js';
import { t } from './i18n.js';

const REMUX_LIMIT = 2 * 1024 ** 3; // больше 2 ГБ не собираем в памяти — отдаём «как есть»
const LIVE_MAX_FAILED = 10; // столько неудач подряд — и запись эфира завершается с тем, что есть

export class JobError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------- сеть

// Сколько ждать ответа или следующей порции данных. Сервер, который перестал отдавать
// сегмент, но не закрыл соединение, иначе «вешал» загрузку навсегда (на 93% и т.п.).
let stallMs = 30000;
/** Для тестов: другой тайм-аут простоя. */
export function setStallTimeout(ms) {
  stallMs = ms;
}

/**
 * Пауза задачи. pause() прерывает текущие запросы, а новые ждут resume(); уже скачанное
 * остаётся в памяти, прерванные куски после продолжения запрашиваются заново.
 */
export class Pauser {
  constructor() {
    this.paused = false;
    this.waiters = new Set();
    this.controllers = new Set();
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    for (const c of this.controllers) c.abort(PAUSE_REASON);
  }

  resume() {
    this.paused = false;
    for (const w of this.waiters) w();
    this.waiters.clear();
  }

  /** Дождаться продолжения (сразу, если паузы нет); отмена задачи прерывает ожидание. */
  wait(signal) {
    if (!this.paused) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        this.waiters.delete(done);
        reject(signal.reason || new DOMException('Aborted', 'AbortError'));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.add(done);
    });
  }

  /** Запрос, который прервёт pause(); возвращает функцию снятия с учёта. */
  track(ac) {
    this.controllers.add(ac);
    return () => this.controllers.delete(ac);
  }
}

const PAUSE_REASON = Object.freeze({ code: 'pause' });

async function fetchBytes(url, { range, signal, retries = 4, onBytes, strict, pauser } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
    await pauser?.wait(signal);
    let counted = 0;
    // свой контроллер на каждую попытку: его отменяют общий сигнал задачи, тайм-аут простоя и пауза
    const ac = new AbortController();
    const untrack = pauser?.track(ac);
    const onAbort = () => ac.abort(signal.reason || new DOMException('Aborted', 'AbortError'));
    signal?.addEventListener('abort', onAbort, { once: true });
    let timer = 0;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => ac.abort(new JobError(t('stalled', shortUrl(url)), 'stall')), stallMs);
    };
    try {
      const headers = {};
      if (range) {
        const end = range.length != null ? range.offset + range.length - 1 : '';
        headers.Range = `bytes=${range.offset}-${end}`;
      }
      arm();
      const res = await fetch(url, { headers, credentials: 'include', signal: ac.signal });
      if (!res.ok) {
        const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
        const err = new JobError(t('httpError', res.status, shortUrl(url)), 'http');
        if (!retryable) throw Object.assign(err, { fatal: true });
        throw err;
      }
      let buf;
      if (res.body) {
        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
          arm();
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          total += value.length;
          counted += value.length;
          onBytes?.(value.length);
        }
        buf = concat(chunks, total);
      } else {
        buf = new Uint8Array(await res.arrayBuffer());
        onBytes?.(buf.length);
        counted = buf.length;
      }
      // Сервер проигнорировал Range и прислал файл целиком
      if (range && res.status === 200 && buf.length > (range.length ?? 0)) {
        buf = buf.subarray(range.offset, range.length != null ? range.offset + range.length : undefined);
      }
      // googlevideo иногда отдаёт 206 с пустым телом — такой кусок нужно запросить снова
      if (strict && range?.length != null && buf.length !== range.length) {
        throw new JobError(t('incompleteResponse', shortUrl(url), buf.length, range.length), 'http');
      }
      return buf;
    } catch (e) {
      if (counted) onBytes?.(-counted);
      if (signal?.aborted) throw signal.reason || e;
      // пауза: после продолжения тот же кусок запрашивается снова, попытка не считается
      if (ac.signal.reason === PAUSE_REASON) {
        attempt--;
        continue;
      }
      // простой: повторяем (браузер может отдать вместо причины обычный AbortError)
      if (ac.signal.reason?.code === 'stall') e = ac.signal.reason;
      else if (e.name === 'AbortError' || e.fatal) throw e;
      lastErr = e;
      if (attempt < retries) await sleep(Math.min(8000, 500 * 2 ** attempt), signal);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      untrack?.();
    }
  }
  throw lastErr;
}

async function fetchText(url, signal) {
  const buf = await fetchBytes(url, { signal });
  return new TextDecoder().decode(buf);
}

function concat(chunks, total) {
  if (total == null) total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].length;
    chunks[i] = null; // освобождаем память по ходу
  }
  return out;
}

const shortUrl = (u) => (u.length > 80 ? u.slice(0, 77) + '…' : u);

/** Параллельно выполняет fn над элементами, сохраняя порядок результатов. */
async function pool(items, concurrency, fn, signal) {
  const results = new Array(items.length);
  let next = 0;
  let failed = null;
  const worker = async () => {
    while (next < items.length && !failed) {
      const i = next++;
      try {
        results[i] = await fn(items[i], i);
      } catch (e) {
        failed = failed || e;
      }
      if (signal?.aborted) failed = failed || signal.reason || new DOMException('Aborted', 'AbortError');
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  if (failed) throw failed;
  return results;
}

// ---------------------------------------------------------------- прогресс

class Progress {
  constructor(onProgress) {
    this.cb = onProgress || (() => {});
    this.state = { phase: 'download', done: 0, total: 0, bytes: 0, estBytes: 0, duration: 0, live: false };
    this.last = 0;
  }
  update(patch = {}, force = false) {
    Object.assign(this.state, patch);
    const now = Date.now();
    if (force || now - this.last > 250) {
      this.last = now;
      this.cb({ ...this.state });
    }
  }
  addBytes(n) {
    this.state.bytes += n;
    this.update();
  }
  addTotal(n) {
    this.state.total += n;
    this.update();
  }
}

// ---------------------------------------------------------------- HLS

async function resolveMediaPlaylist(url, signal) {
  const text = await fetchText(url, signal);
  let pl = parseM3U8(text, url);
  if (pl.type === 'master') {
    if (pl.drm) throw new JobError(t('drmProtected'), 'drm');
    const best = [...pl.variants].sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)[0];
    if (!best) throw new JobError(t('noVariants'), 'parse');
    url = best.url;
    pl = parseM3U8(await fetchText(url, signal), url);
  }
  if (pl.drm) throw new JobError(t('drmHls'), 'drm');
  return { url, pl };
}

class HlsTrack {
  constructor(url, ctx) {
    this.url = url;
    this.ctx = ctx;
    this.keys = new Map();
    this.maps = new Map();
    this.pieces = []; // Uint8Array по порядку
    this.size = 0;
    this.fmp4 = false;
    this.lastMapKey = null;
    this.duration = 0;
  }

  async key(seg) {
    const k = seg.key.url;
    if (!this.keys.has(k)) {
      this.keys.set(k, (async () => {
        const raw = await fetchBytes(k, { signal: this.ctx.signal, pauser: this.ctx.pauser });
        if (raw.length !== 16) throw new JobError(t('badAesKey'), 'drm');
        return crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
      })());
    }
    return this.keys.get(k);
  }

  async map(seg) {
    const k = seg.map.url + '|' + (seg.map.range ? seg.map.range.offset : '');
    if (!this.maps.has(k)) {
      this.maps.set(k, (async () => {
        let data = await fetchBytes(seg.map.url, { range: seg.map.range, signal: this.ctx.signal, pauser: this.ctx.pauser });
        if (seg.key) {
          // init-сегмент шифруется тем же ключом, если он указан до EXT-X-MAP
          try {
            data = await this.decrypt(seg, data);
          } catch { /* init не был зашифрован */ }
        }
        return data;
      })());
    }
    return { key: k, data: await this.maps.get(k) };
  }

  async decrypt(seg, data) {
    const key = await this.key(seg);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(seg) }, key, data));
  }

  async fetchSegment(seg) {
    const { signal, progress } = this.ctx;
    let data = await fetchBytes(seg.url, { range: seg.range, signal, pauser: this.ctx.pauser, onBytes: (n) => progress.addBytes(n) });
    if (seg.key) data = await this.decrypt(seg, data);
    let map = null;
    if (seg.map) map = await this.map(seg);
    return { data, map };
  }

  append(seg, res) {
    if (res.map && res.map.key !== this.lastMapKey) {
      this.pieces.push(res.map.data);
      this.size += res.map.data.length;
      this.lastMapKey = res.map.key;
    }
    this.pieces.push(res.data);
    this.size += res.data.length;
    this.duration += seg.duration || 0;
  }

  async downloadVod(pl) {
    this.fmp4 = pl.fmp4;
    const { ctx } = this;
    const segs = pl.segments;
    ctx.progress.update({ total: ctx.progress.state.total + segs.length });
    const results = await pool(segs, ctx.concurrency, async (seg) => {
      const r = await this.fetchSegment(seg);
      ctx.progress.update({ done: ctx.progress.state.done + 1 });
      return r;
    }, ctx.signal);
    results.forEach((r, i) => this.append(segs[i], r));
  }

  async downloadLive(pl) {
    this.fmp4 = pl.fmp4;
    const { ctx } = this;
    let lastSeq = -1;
    let failedSegs = 0; // подряд не скачанных сегментов
    let failedRefresh = 0; // подряд неудачных обновлений плейлиста
    ctx.progress.update({ live: true }, true);
    for (;;) {
      const fresh = pl.segments.filter((s) => s.seq > lastSeq);
      if (fresh.length) {
        // Один сегмент, который успел выпасть из окна эфира (404) или не скачался,
        // не должен обрывать всю запись — пропускаем его и пишем дальше.
        const results = await pool(fresh, Math.min(ctx.concurrency, 4), (s) => this.fetchSegment(s).catch((e) => {
          if (e.name === 'AbortError') throw e;
          console.warn('Сегмент эфира пропущен', s.url, e);
          return null;
        }), ctx.signal);
        let got = 0;
        results.forEach((r, i) => {
          if (!r) return;
          this.append(fresh[i], r);
          got++;
        });
        failedSegs = got ? 0 : failedSegs + fresh.length;
        lastSeq = fresh[fresh.length - 1].seq;
        ctx.progress.update({ done: ctx.progress.state.done + got, duration: Math.max(ctx.progress.state.duration, this.duration) }, true);
        if (failedSegs >= LIVE_MAX_FAILED) {
          if (!this.size) throw new JobError(t('liveNoSegments'), 'http');
          console.warn('Сегменты эфира перестали скачиваться — сохраняю записанное');
          break;
        }
      }
      if (!pl.live || ctx.stopRequested()) break;
      const wait = Math.max(1000, (pl.targetDuration || 4) * (fresh.length ? 500 : 250));
      const until = Date.now() + wait;
      while (Date.now() < until && !ctx.stopRequested()) await sleep(250, ctx.signal);
      if (ctx.stopRequested()) break;
      try {
        pl = parseM3U8(await fetchText(this.url, ctx.signal), this.url);
        failedRefresh = 0;
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        // временная ошибка обновления плейлиста — пробуем ещё раз, но не бесконечно:
        // эфир мог закончиться, и тогда сохраняем то, что успели записать
        if (++failedRefresh >= LIVE_MAX_FAILED) {
          if (!this.size) throw e;
          console.warn('Плейлист эфира больше не обновляется — сохраняю записанное', e);
          break;
        }
      }
    }
  }

  async run() {
    const { url, pl } = await resolveMediaPlaylist(this.url, this.ctx.signal);
    this.url = url;
    if (pl.live) await this.downloadLive(pl);
    else await this.downloadVod(pl);
    return this.result();
  }

  result() {
    const track = makeTrack(this.pieces);
    this.pieces = [];
    if (this.fmp4) track.container = 'mp4';
    return track;
  }
}

// ---------------------------------------------------------------- дорожки кусками
//
// Дорожка — { parts: Uint8Array[], size, container }. Кусками, а не одним массивом:
// браузер не создаёт Blob из одного массива больше 2 ГБ («ArrayBuffer/ArrayBufferView size
// exceeds the supported range»), а склейка ещё и удваивает расход памяти. Склеиваем только
// для сборки в ffmpeg — это бывает лишь для дорожек меньше REMUX_LIMIT.

/** Дорожка из кусков; контейнер определяется по первым байтам. */
function makeTrack(parts, container = '') {
  const list = parts.filter((p) => p && p.length);
  const size = list.reduce((s, p) => s + p.length, 0);
  return { parts: list, size, container: container || sniffContainer(headOf(list)) };
}

/** Первые n байт дорожки (куски бывают короче заголовка). */
function headOf(parts, n = 1024) {
  const out = [];
  let have = 0;
  for (const p of parts) {
    if (have >= n) break;
    const piece = p.subarray(0, n - have);
    out.push(piece);
    have += piece.length;
  }
  return concat(out, have);
}

/** Склеить дорожку в один массив (только для ffmpeg); куски заменяются результатом. */
function joinTrack(track) {
  if (track.parts.length !== 1) track.parts = [concat(track.parts, track.size)];
  return track.parts[0];
}

const BLOB_PART_MAX = 512 * 1024 * 1024;

/**
 * Куски для new Blob(): каждый не больше max байт (большой массив режется на подмассивы
 * без копирования) — так Blob собирается из файла любого размера.
 */
export function blobParts(parts, max = BLOB_PART_MAX) {
  const out = [];
  for (const p of parts) {
    if (p.length <= max) out.push(p);
    else for (let off = 0; off < p.length; off += max) out.push(p.subarray(off, Math.min(off + max, p.length)));
  }
  return out;
}

function sniffContainer(data) {
  if (!data || data.length < 4) return 'ts';
  if (data[0] === 0x47 && (data.length < 189 || data[188] === 0x47)) return 'ts';
  if (data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) return 'webm';
  const tag = String.fromCharCode(data[4], data[5], data[6], data[7]);
  if (['ftyp', 'moov', 'moof', 'styp', 'sidx', 'free'].includes(tag)) return 'mp4';
  if (data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33) return 'aac'; // ID3 + packed audio
  if (data[0] === 0xff && (data[1] & 0xf0) === 0xf0) return 'aac';
  return 'ts';
}

async function runHls(spec, ctx) {
  const video = new HlsTrack(spec.url, ctx);
  const audio = spec.audioUrl ? new HlsTrack(spec.audioUrl, ctx) : null;
  const [v, a] = await Promise.all([video.run(), audio ? audio.run() : null]);
  return { video: v, audio: a };
}

// ---------------------------------------------------------------- DASH

async function runDash(spec, ctx) {
  const text = await fetchText(spec.url, ctx.signal);
  const mpd = parseMpd(text, spec.url);
  if (mpd.dynamic) throw new JobError(t('dashLiveUnsupported'), 'live');
  if (mpd.drm) throw new JobError(t('drmDash'), 'drm');

  const tracks = [];
  if (spec.dash?.video) tracks.push({ role: 'video', parts: collectTrack(mpd, { type: 'video', ...spec.dash.video }) });
  if (spec.dash?.audio) tracks.push({ role: 'audio', parts: collectTrack(mpd, { type: 'audio', ...spec.dash.audio }) });
  if (!tracks.length) throw new JobError(t('noTracks'), 'parse');

  const total = tracks.reduce((s, t) => s + t.parts.reduce((x, p) => x + p.segments.length + (p.init ? 1 : 0), 0), 0);
  ctx.progress.update({ total }, true);

  const out = {};
  for (const t of tracks) {
    const pieces = [];
    for (const p of t.parts) {
      if (p.init) pieces.push(p.init);
      pieces.push(...p.segments);
    }
    const datas = await pool(pieces, ctx.concurrency, async (piece) => {
      const d = await fetchBytes(piece.url, { range: piece.range, signal: ctx.signal, pauser: ctx.pauser, onBytes: (n) => ctx.progress.addBytes(n) });
      ctx.progress.update({ done: ctx.progress.state.done + 1 });
      return d;
    }, ctx.signal);
    const mime = t.parts[0]?.mime || '';
    out[t.role] = makeTrack(datas, mime.includes('webm') ? 'webm' : '');
  }
  return out;
}

// ---------------------------------------------------------------- YouTube

// googlevideo отдаёт данные кусками; 8 МБ на запрос — хороший компромисс
// между скоростью и памятью.
const YT_CHUNK = 8 * 1024 * 1024;

function ytContainer(mime) {
  return /webm/i.test(mime || '') ? 'webm' : 'mp4';
}

async function ytTrack(url, size, mime, ctx) {
  // Размер неизвестен — качаем одним запросом и определяем контейнер по содержимому
  if (!size || size <= 0) {
    const data = await fetchBytes(url, { signal: ctx.signal, pauser: ctx.pauser, onBytes: (n) => ctx.progress.addBytes(n) });
    return makeTrack([data]);
  }
  const parts = [];
  for (let offset = 0; offset < size; offset += YT_CHUNK) {
    parts.push({ offset, length: Math.min(YT_CHUNK, size - offset) });
  }
  ctx.progress.addTotal(parts.length);
  const datas = await pool(parts, ctx.concurrency, async (part) => {
    const data = await fetchBytes(url, {
      range: part,
      strict: true,
      signal: ctx.signal,
      pauser: ctx.pauser,
      onBytes: (n) => ctx.progress.addBytes(n),
    });
    ctx.progress.update({ done: ctx.progress.state.done + 1 });
    return data;
  }, ctx.signal);
  return makeTrack(datas, ytContainer(mime));
}

/** Видео и звук YouTube лежат отдельными дорожками — качаем их параллельно и сводим в MP4. */
async function runYt(spec, ctx) {
  // у аудио-варианта YouTube ("только звук") одна дорожка — она и есть spec.url
  const audioSrc = spec.audioUrl
    ? { url: spec.audioUrl, size: spec.audioSize, mime: spec.audioMime }
    : spec.audioOnly ? { url: spec.url, size: spec.size, mime: spec.mime } : null;
  // Если одна дорожка не скачалась, вторую дальше качать незачем — останавливаем её.
  const inner = new AbortController();
  const onAbort = () => inner.abort(ctx.signal.reason);
  if (ctx.signal?.aborted) onAbort();
  else ctx.signal?.addEventListener('abort', onAbort, { once: true });
  const sub = { ...ctx, signal: inner.signal };
  const track = (src) => ytTrack(src.url, src.size, src.mime, sub).catch((e) => {
    inner.abort(e);
    throw e;
  });
  try {
    const [video, audio] = await Promise.all([
      spec.audioOnly ? null : track({ url: spec.url, size: spec.size, mime: spec.mime }),
      audioSrc ? track(audioSrc) : null,
    ]);
    return { video, audio };
  } catch (e) {
    if (/HTTP 403/.test(e?.message || '')) {
      throw new JobError(t('yt403'), 'http');
    }
    throw e;
  } finally {
    ctx.signal?.removeEventListener('abort', onAbort);
  }
}

// ---------------------------------------------------------------- сборка

const RAW_EXT = { ts: 'ts', mp4: 'mp4', webm: 'webm', aac: 'aac' };

// ---------------------------------------------------------------- есть ли в дорожке видео
//
// Музыку сайты часто отдают обычным HLS: в списке это «поток», а внутри только звук. Такой
// поток сохраняем аудиофайлом (M4A или MP3), а не MP4 без картинки.

const TS_VIDEO = new Set([0x01, 0x02, 0x10, 0x1b, 0x24, 0x42, 0xea]);
const TS_AUDIO = { 0x0f: 'aac', 0x11: 'aac', 0x03: 'mp3', 0x04: 'mp3', 0x81: 'ac3', 0x87: 'eac3' };

/** Первые n байт дорожки (она хранится кусками). */
function headBytes(track, n) {
  const out = new Uint8Array(Math.min(n, track.size));
  let off = 0;
  for (const p of track.parts) {
    if (off >= out.length) break;
    const take = p.subarray(0, out.length - off);
    out.set(take, off);
    off += take.length;
  }
  return out;
}

/** Потоки MPEG-TS по таблицам PAT/PMT: { video: bool, audio: 'aac'|'mp3'|… } или null. */
export function tsStreams(buf) {
  let pmtPid = -1;
  for (let i = 0; i + 188 <= buf.length; i += 188) {
    if (buf[i] !== 0x47) return null;
    const pid = ((buf[i + 1] & 0x1f) << 8) | buf[i + 2];
    const start = (buf[i + 1] & 0x40) !== 0;
    if (!start || (pid !== 0 && pid !== pmtPid)) continue;
    let p = i + 4;
    if (buf[i + 3] & 0x20) p += 1 + buf[p]; // поле адаптации
    p += 1 + buf[p]; // pointer_field
    if (p + 12 > i + 188) continue;
    const sectionEnd = Math.min(i + 188, p + 3 + (((buf[p + 1] & 0x0f) << 8) | buf[p + 2]) - 4);
    if (pid === 0 && buf[p] === 0x00) {
      // PAT: первая программа
      for (let q = p + 8; q + 4 <= sectionEnd; q += 4) {
        const prog = (buf[q] << 8) | buf[q + 1];
        if (prog !== 0) {
          pmtPid = ((buf[q + 2] & 0x1f) << 8) | buf[q + 3];
          break;
        }
      }
    } else if (pid === pmtPid && buf[p] === 0x02) {
      // PMT: типы элементарных потоков
      let q = p + 12 + (((buf[p + 10] & 0x0f) << 8) | buf[p + 11]);
      let video = false;
      let audio = '';
      while (q + 5 <= sectionEnd) {
        const type = buf[q];
        if (TS_VIDEO.has(type)) video = true;
        else if (TS_AUDIO[type] && !audio) audio = TS_AUDIO[type];
        q += 5 + (((buf[q + 3] & 0x0f) << 8) | buf[q + 4]);
      }
      return { video, audio };
    }
  }
  return null;
}

/** Есть ли видео в MP4/fMP4: по типам дорожек (hdlr) в начале файла. null — не понять. */
export function mp4Streams(buf) {
  let video = false;
  let audio = false;
  for (let i = 4; i + 16 <= buf.length; i++) {
    // 'hdlr' + version/flags(4) + pre_defined(4) + handler_type(4)
    if (buf[i] !== 0x68 || buf[i + 1] !== 0x64 || buf[i + 2] !== 0x6c || buf[i + 3] !== 0x72) continue;
    const type = String.fromCharCode(buf[i + 12], buf[i + 13], buf[i + 14], buf[i + 15]);
    if (type === 'vide') video = true;
    if (type === 'soun') audio = true;
  }
  return video || audio ? { video, audio: audio ? 'aac' : '' } : null;
}

/** Дорожка «видео», в которой на деле только звук: { audio: кодек } или null. */
function audioInsideVideo(video) {
  if (!video?.size || !['ts', 'mp4'].includes(video.container)) return null;
  const head = headBytes(video, 512 * 1024);
  const s = video.container === 'ts' ? tsStreams(head) : mp4Streams(head);
  return s && !s.video && s.audio ? s : null;
}

/** Аргументы ffmpeg с тегами трека (исполнитель, название, альбом). */
function tagArgs(tags) {
  const out = [];
  for (const k of ['title', 'artist', 'album']) {
    const v = typeof tags?.[k] === 'string' ? tags[k].replace(/[\r\n]+/g, ' ').trim().slice(0, 300) : '';
    if (v) out.push('-metadata', `${k}=${v}`);
  }
  return out;
}

async function remux(loadLibav, video, audio, audioOnly, { tags = null, audioCodec = '' } = {}) {
  const av = await loadLibav();
  const inputs = [];
  if (video) inputs.push({ name: `in_v.${RAW_EXT[video.container] || 'bin'}`, t: video });
  if (audio) inputs.push({ name: `in_a.${RAW_EXT[audio.container] || 'bin'}`, t: audio });

  const maps = [];
  if (video && audio) maps.push('-map', '0:v:0?', '-map', '1:a:0');
  else if (audioOnly) maps.push('-map', '0:a?');
  else maps.push('-map', '0:v?', '-map', '0:a?');

  // в сборке libav есть муксеры mp4, mp3 и matroska (webm — нет)
  const m4a = { fmt: 'mp4', ext: 'm4a', extra: ['-movflags', '+faststart'] };
  const mp3 = { fmt: 'mp3', ext: 'mp3', extra: ['-id3v2_version', '3'] };
  const attempts = audioOnly
    ? [...(audioCodec === 'mp3' ? [mp3, m4a] : [m4a, mp3]), { fmt: 'matroska', ext: 'mka', extra: [] }]
    : [{ fmt: 'mp4', ext: 'mp4', extra: ['-movflags', '+faststart'] }, { fmt: 'matroska', ext: 'mkv', extra: [] }];

  // всё после loadLibav — внутри try: finally обязан вызвать terminate(), иначе
  // очередь сборки в offscreen не освободится и все следующие задачи зависнут
  let done = false;
  try {
    for (const i of inputs) {
      const data = joinTrack(i.t);
      try {
        await av.writeFile(i.name, data);
      } finally {
        // Worker сборки забирает массив без копирования: если сборка не удастся,
        // дорожку нужно будет взять обратно из его файловой системы
        i.moved = data.length !== i.t.size;
      }
    }
    for (const a of attempts) {
      const out = `out.${a.ext}`;
      const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-fflags', '+genpts+discardcorrupt'];
      for (const i of inputs) args.push('-i', i.name);
      args.push(...maps, '-c', 'copy', '-ignore_unknown', ...tagArgs(tags), ...a.extra, '-f', a.fmt, '-y', out);
      let rc;
      try {
        rc = await av.ffmpeg(...args);
      } catch (e) {
        rc = -1;
        console.warn('ffmpeg exception', e);
      }
      let data = null;
      try {
        data = await av.readFile(out);
      } catch { /* нет файла */ }
      try {
        await av.unlink(out);
      } catch { /* */ }
      if (rc === 0 && data && data.length > 1024) {
        done = true;
        return { parts: [data], size: data.length, ext: a.ext };
      }
      console.warn(`ffmpeg -f ${a.fmt} завершился с кодом ${rc}`);
    }
    return null;
  } finally {
    for (const i of inputs) {
      if (!done && i.moved) await restoreInput(av, i);
      try {
        await av.unlink(i.name);
      } catch { /* */ }
    }
    try {
      av.terminate?.();
    } catch { /* */ }
  }
}

/** Вернуть дорожку, отданную в Worker сборки, чтобы сохранить её «как есть». */
async function restoreInput(av, i) {
  try {
    const data = await av.readFile(i.name);
    if (data?.length === i.t.size) {
      i.t.parts = [data];
      return;
    }
  } catch (e) {
    console.warn('Не удалось вернуть дорожку из сборки', e);
  }
  i.t.parts = [];
  i.t.size = 0;
  i.t.lost = true;
}

function rawFiles(video, audio) {
  const files = [];
  if (video) files.push({ parts: video.parts, size: video.size, ext: RAW_EXT[video.container] || 'bin', suffix: audio ? '.video' : '' });
  if (audio) files.push({ parts: audio.parts, size: audio.size, ext: RAW_EXT[audio.container] || 'bin', suffix: video ? '.audio' : '' });
  return files;
}

/**
 * Выполняет задачу загрузки.
 * spec: { kind: 'hls'|'dash'|'yt', url, audioUrl?, size?, mime?, audioSize?, audioMime?,
 *         dash?: { video, audio }, audioOnly?, concurrency?, remux? }
 * env:  { signal, onProgress, stopRequested, loadLibav }
 * Возвращает { files: [{ parts: Uint8Array[], size, ext, suffix }] } — файл кусками (см. blobParts)
 */
export async function runJob(spec, env) {
  const progress = new Progress(env.onProgress);
  progress.update({ estBytes: spec.estBytes || 0 }, true);
  const ctx = {
    signal: env.signal,
    progress,
    concurrency: Math.max(1, Math.min(16, spec.concurrency || 6)),
    stopRequested: env.stopRequested || (() => false),
    pauser: env.pauser || null, // пауза (см. Pauser); у записи эфира её нет
  };

  let tracks;
  if (spec.kind === 'hls') tracks = await runHls(spec, ctx);
  else if (spec.kind === 'dash') tracks = await runDash(spec, ctx);
  else if (spec.kind === 'yt') tracks = await runYt(spec, ctx);
  else throw new JobError(t('unknownJob', spec.kind), 'internal');

  const { video, audio } = tracks;
  if (!video?.size && !audio?.size) throw new JobError(t('noData'), 'empty');

  let audioOnly = !!spec.audioOnly || (!video && !!audio);
  // поток без картинки (частый случай для музыки): сохраняем аудиофайлом
  const inner = !audioOnly && !audio ? audioInsideVideo(video) : null;
  if (inner) audioOnly = true;
  const audioCodec = inner?.audio || '';
  const totalSize = (video?.size || 0) + (audio?.size || 0);
  const canRemux = spec.remux !== false && env.loadLibav && totalSize < REMUX_LIMIT;
  const needRemux = canRemux && (!!(video && audio) || video?.container === 'ts' || video?.container === 'mp4' || audioOnly);

  if (needRemux) {
    progress.update({ phase: 'mux' }, true);
    try {
      const r = await remux(env.loadLibav, video, audio, audioOnly, { tags: spec.tags, audioCodec });
      if (r) return { files: [{ parts: r.parts, size: r.size, ext: r.ext, suffix: '' }] };
    } catch (e) {
      console.warn('Сборка не удалась, сохраняю дорожки как есть', e);
    }
  }
  if (video?.lost || audio?.lost) throw new JobError(t('muxLost'), 'mux');
  return { files: rawFiles(video, audio) };
}
