// Парсер DASH (MPD): представления и списки сегментов.
import { parseXml, child, childrenOf } from './xml.js';
import { resolveUrl, parseIsoDuration } from './util.js';
import { t } from './i18n.js';

function parseRange(str) {
  if (!str) return null;
  const [a, b] = str.split('-').map((x) => parseInt(x, 10));
  if (!isFinite(a)) return null;
  return { offset: a, length: isFinite(b) ? b - a + 1 : undefined };
}

function baseFor(node, parentBase) {
  const b = child(node, 'BaseURL');
  return b && b.text.trim() ? resolveUrl(b.text.trim(), parentBase) : parentBase;
}

function fillTemplate(tpl, vars) {
  return tpl.replace(/\$(RepresentationID|Number|Bandwidth|Time|SubNumber)?(%0(\d+)d)?\$/g, (m, name, _f, width) => {
    if (!name) return '$';
    let v = vars[name];
    if (v == null) return m;
    v = String(v);
    if (width) v = v.padStart(parseInt(width, 10), '0');
    return v;
  });
}

function detectType(rep, as) {
  const ct = rep.attrs.contentType || as.attrs.contentType || '';
  if (ct) return ct === 'text' ? 'text' : ct;
  const mime = rep.attrs.mimeType || as.attrs.mimeType || '';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('text/') || mime.includes('ttml')) return 'text';
  const codecs = rep.attrs.codecs || as.attrs.codecs || '';
  if (/^(avc|hev|hvc|vp0?[89]|av01|dvh)/i.test(codecs)) return 'video';
  if (/^(mp4a|opus|ac-3|ec-3|flac|vorbis)/i.test(codecs)) return 'audio';
  if (/^(wvtt|stpp)/i.test(codecs)) return 'text';
  if (rep.attrs.width || as.attrs.width) return 'video';
  return 'unknown';
}

/** Сливает атрибуты SegmentTemplate/SegmentList с уровней Period > AS > Rep. */
function mergedSeg(nodes, name) {
  let merged = null;
  for (const n of nodes) {
    const s = child(n, name);
    if (!s) continue;
    merged = merged || { attrs: {}, children: [] };
    Object.assign(merged.attrs, s.attrs);
    const tl = child(s, 'SegmentTimeline');
    const init = child(s, 'Initialization');
    const urls = childrenOf(s, 'SegmentURL');
    if (tl) merged.timeline = tl;
    if (init) merged.init = init;
    if (urls.length) merged.urls = urls;
  }
  return merged;
}

function buildSegments({ period, as, rep, base, periodDuration, repVars }) {
  const levels = [period, as, rep];
  const tpl = mergedSeg(levels, 'SegmentTemplate');
  if (tpl) {
    const a = tpl.attrs;
    const timescale = parseFloat(a.timescale || '1') || 1;
    const startNumber = parseInt(a.startNumber ?? '1', 10);
    let initUrl = a.initialization || tpl.init?.attrs.sourceURL;
    const init = initUrl ? { url: resolveUrl(fillTemplate(initUrl, repVars), base), range: null } : null;
    const segments = [];
    if (tpl.timeline) {
      let t = 0;
      let number = startNumber;
      const S = childrenOf(tpl.timeline, 'S');
      const pto = parseFloat(a.presentationTimeOffset || '0') || 0;
      const endTime = periodDuration ? pto + periodDuration * timescale : Infinity;
      S.forEach((s, idx) => {
        if (s.attrs.t != null) t = parseFloat(s.attrs.t);
        const d = parseFloat(s.attrs.d);
        let r = parseInt(s.attrs.r || '0', 10);
        if (r < 0) {
          const nextT = S[idx + 1]?.attrs.t != null ? parseFloat(S[idx + 1].attrs.t) : endTime;
          r = isFinite(nextT) ? Math.ceil((nextT - t) / d) - 1 : 0;
        }
        for (let k = 0; k <= r; k++) {
          segments.push({
            url: resolveUrl(fillTemplate(a.media, { ...repVars, Number: number, Time: t }), base),
            range: null,
            duration: d / timescale,
          });
          t += d;
          number++;
        }
      });
    } else if (a.duration && a.media) {
      const segDur = parseFloat(a.duration) / timescale;
      const count = periodDuration ? Math.ceil(periodDuration / segDur - 1e-6) : 0;
      for (let k = 0; k < count; k++) {
        segments.push({
          url: resolveUrl(fillTemplate(a.media, { ...repVars, Number: startNumber + k, Time: Math.round(k * segDur * timescale) }), base),
          range: null,
          duration: segDur,
        });
      }
    } else if (a.media) {
      segments.push({ url: resolveUrl(fillTemplate(a.media, repVars), base), range: null });
    }
    return { init, segments };
  }

  const list = mergedSeg(levels, 'SegmentList');
  if (list) {
    const init = list.init
      ? { url: resolveUrl(list.init.attrs.sourceURL || base, base), range: parseRange(list.init.attrs.range) }
      : null;
    const timescale = parseFloat(list.attrs.timescale || '1') || 1;
    const segDur = list.attrs.duration ? parseFloat(list.attrs.duration) / timescale : 0;
    const segments = (list.urls || []).map((u) => ({
      url: u.attrs.media ? resolveUrl(u.attrs.media, base) : base,
      range: parseRange(u.attrs.mediaRange),
      duration: segDur,
    }));
    return { init, segments };
  }

  // SegmentBase или просто BaseURL: один файл целиком.
  return { init: null, segments: [{ url: base, range: null, duration: periodDuration }] };
}

/**
 * Разбирает MPD.
 * Возвращает { dynamic, duration, drm, periods: [{ duration, adaptations: [{ type, lang, drm, reps: [...] }] }] }
 */
export function parseMpd(text, mpdUrl) {
  const doc = parseXml(text);
  const mpd = child(doc, 'MPD');
  if (!mpd) throw new Error(t('notMpd'));
  const dynamic = mpd.attrs.type === 'dynamic';
  const totalDuration = parseIsoDuration(mpd.attrs.mediaPresentationDuration);
  const mpdBase = baseFor(mpd, mpdUrl);
  const periodNodes = childrenOf(mpd, 'Period');
  let anyDrm = false;

  const periods = periodNodes.map((period, pi) => {
    const start = parseIsoDuration(period.attrs.start);
    let duration = parseIsoDuration(period.attrs.duration);
    if (!duration) {
      const nextStart = periodNodes[pi + 1] ? parseIsoDuration(periodNodes[pi + 1].attrs.start) : null;
      duration = nextStart ? nextStart - start : Math.max(0, totalDuration - start);
    }
    const pBase = baseFor(period, mpdBase);
    const adaptations = childrenOf(period, 'AdaptationSet').map((as, ai) => {
      const asBase = baseFor(as, pBase);
      const asDrm = childrenOf(as, 'ContentProtection').length > 0;
      const roles = childrenOf(as, 'Role').map((r) => r.attrs.value);
      const label = child(as, 'Label')?.text.trim() || as.attrs.label || '';
      const reps = childrenOf(as, 'Representation').map((rep) => {
        const base = baseFor(rep, asBase);
        const drm = asDrm || childrenOf(rep, 'ContentProtection').length > 0;
        if (drm) anyDrm = true;
        const repVars = { RepresentationID: rep.attrs.id, Bandwidth: rep.attrs.bandwidth };
        const { init, segments } = buildSegments({ period, as, rep, base, periodDuration: duration, repVars });
        const fr = rep.attrs.frameRate || as.attrs.frameRate || '';
        return {
          id: rep.attrs.id || '',
          type: detectType(rep, as),
          bandwidth: parseInt(rep.attrs.bandwidth || '0', 10) || 0,
          width: parseInt(rep.attrs.width || as.attrs.width || '0', 10) || 0,
          height: parseInt(rep.attrs.height || as.attrs.height || '0', 10) || 0,
          frameRate: fr.includes('/') ? fr.split('/')[0] / fr.split('/')[1] : parseFloat(fr) || 0,
          codecs: rep.attrs.codecs || as.attrs.codecs || '',
          mime: rep.attrs.mimeType || as.attrs.mimeType || '',
          lang: as.attrs.lang || rep.attrs.lang || '',
          drm,
          init,
          segments,
        };
      });
      const type = reps[0]?.type || detectType({ attrs: {} }, as);
      return { index: ai, type, lang: as.attrs.lang || '', label, roles, drm: asDrm, reps };
    });
    return { id: period.attrs.id || String(pi), start, duration, adaptations };
  });

  const duration = totalDuration || periods.reduce((s, p) => s + (p.duration || 0), 0);
  return { dynamic, duration, drm: anyDrm, periods };
}

/** Все представления первого периода данного типа, лучшие сверху. */
export function listReps(mpd, type) {
  const p = mpd.periods[0];
  if (!p) return [];
  const reps = [];
  for (const as of p.adaptations) {
    if (as.type !== type) continue;
    for (const r of as.reps) reps.push({ ...r, lang: r.lang || as.lang, label: as.label, roles: as.roles });
  }
  return reps.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
}

/**
 * Собирает сегменты выбранной дорожки по всем периодам.
 * selector: { type, id, bandwidth, lang }
 */
export function collectTrack(mpd, selector) {
  const parts = [];
  for (const p of mpd.periods) {
    const cands = [];
    for (const as of p.adaptations) {
      if (as.type !== selector.type) continue;
      for (const r of as.reps) cands.push({ r, as });
    }
    if (!cands.length) continue;
    let pick = cands.find((c) => c.r.id === selector.id && (!selector.lang || (c.r.lang || c.as.lang) === selector.lang));
    if (!pick) pick = cands.find((c) => c.r.id === selector.id);
    if (!pick) {
      const pool = selector.lang ? cands.filter((c) => (c.r.lang || c.as.lang) === selector.lang) : cands;
      pick = (pool.length ? pool : cands).reduce((best, c) =>
        Math.abs(c.r.bandwidth - selector.bandwidth) < Math.abs(best.r.bandwidth - selector.bandwidth) ? c : best);
    }
    parts.push({ init: pick.r.init, segments: pick.r.segments, codecs: pick.r.codecs, mime: pick.r.mime });
  }
  return parts;
}
