// MAIN-мир youtube.com: забирает данные плеера (ytInitialPlayerResponse /
// getPlayerResponse) и передаёт их content script'у через window.postMessage.
// Content script пересылает их в service worker, где из них строятся варианты
// скачивания, а рабочие ссылки на дорожки берутся из реальных запросов плеера.
(() => {
  if (window.__saveItLocalYtPage) return;
  window.__saveItLocalYtPage = true;

  const MAX_FORMATS = 80;
  const MAX_TRIES = 24; // ~36 c после загрузки страницы
  let lastSig = '';
  let tries = 0;

  const plainMime = (mime) => String(mime || '').split(';')[0].trim().toLowerCase();

  function thumbOf(vd) {
    const list = vd?.thumbnail?.thumbnails;
    if (!Array.isArray(list) || !list.length) return [];
    const best = [...list].sort((a, b) => (b.width || 0) - (a.width || 0))[0];
    return best?.url ? [{ url: best.url, width: best.width || 0, height: best.height || 0 }] : [];
  }

  /** Параметр id ссылки googlevideo — по нему фон узнаёт запросы плеера к этому ролику. */
  function gvIdOf(f) {
    let raw = typeof f.url === 'string' ? f.url : '';
    if (!raw) {
      const cipher = f.signatureCipher || f.cipher;
      if (typeof cipher === 'string') raw = new URLSearchParams(cipher).get('url') || '';
    }
    try {
      return raw ? new URL(raw).searchParams.get('id') || '' : '';
    } catch {
      return '';
    }
  }

  function shrinkFormat(f) {
    const mime = plainMime(f.mimeType);
    if (!/^(video|audio)\//.test(mime)) return null; // m3u8-«форматы» и субтитры не нужны
    const out = {
      itag: f.itag,
      mimeType: f.mimeType,
      bitrate: f.bitrate,
      width: f.width,
      height: f.height,
      fps: f.fps,
      contentLength: f.contentLength,
      approxDurationMs: f.approxDurationMs,
      qualityLabel: f.qualityLabel,
      audioQuality: f.audioQuality,
    };
    // signatureCipher не разбираем: рабочую ссылку всё равно даёт сам плеер
    if (typeof f.url === 'string' && /^https?:/i.test(f.url)) out.url = f.url;
    const gvId = gvIdOf(f);
    if (gvId) out.gvId = gvId;
    return out;
  }

  function playerResponse() {
    let pr = null;
    try {
      pr = document.getElementById('movie_player')?.getPlayerResponse?.() || null;
    } catch {
      /* плеер ещё не готов */
    }
    if (!pr?.streamingData) pr = window.ytInitialPlayerResponse || null;
    return pr;
  }

  function payload() {
    const pr = playerResponse();
    const sd = pr?.streamingData;
    if (!sd) return null;
    const vd = pr.videoDetails || {};
    const shrink = (list) => (Array.isArray(list) ? list : []).slice(0, MAX_FORMATS).map(shrinkFormat).filter(Boolean);
    // SABR: плеер качает через один общий адрес, у адаптивных форматов нет своих ссылок —
    // перехватывать нечего, и включение качества в плеере не поможет
    const adaptive = Array.isArray(sd.adaptiveFormats) ? sd.adaptiveFormats : [];
    const sabr = !!sd.serverAbrStreamingUrl
      || (adaptive.length > 0 && adaptive.every((f) => !f.url && !f.signatureCipher && !f.cipher));
    return {
      videoDetails: {
        videoId: vd.videoId || '',
        title: vd.title || '',
        author: vd.author || '',
        lengthSeconds: vd.lengthSeconds,
        isLive: !!vd.isLive,
        thumbnail: { thumbnails: thumbOf(vd) },
      },
      streamingData: {
        formats: shrink(sd.formats),
        adaptiveFormats: shrink(sd.adaptiveFormats),
        hlsManifestUrl: sd.hlsManifestUrl || '',
        sabr,
      },
      playabilityStatus: pr.playabilityStatus?.liveStreamability ? { liveStreamability: {} } : {},
    };
  }

  function signature(data) {
    const list = (data.streamingData.formats || []).concat(data.streamingData.adaptiveFormats || []);
    return [
      data.videoDetails.videoId,
      data.videoDetails.lengthSeconds,
      data.streamingData.hlsManifestUrl,
      data.streamingData.sabr ? 'sabr' : '',
      list.map((f) => `${f.itag}${f.url ? '+' : ''}${f.contentLength || ''}`).join(','),
    ].join('|');
  }

  function report(force = false) {
    let data;
    try {
      data = payload();
    } catch {
      return;
    }
    if (!data) return;
    const sig = signature(data);
    if (!force && sig === lastSig) return;
    lastSig = sig;
    try {
      window.postMessage({ source: 'saveitlocal', type: 'ytPlayer', data }, location.origin);
    } catch {
      /* страница закрывается */
    }
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    if (e.data?.source === 'saveitlocal' && e.data.type === 'ytHello') report(true);
  });

  for (const ev of ['yt-navigate-finish', 'yt-page-data-updated', 'yt-player-updated', 'yt-page-data-window-updated']) {
    document.addEventListener(ev, () => {
      lastSig = '';
      report(true);
    });
  }

  // YouTube Music переключает треки сам, без событий навигации: новый трек — новая загрузка
  // в <video>, после неё у плеера уже данные этого трека
  document.addEventListener('loadstart', () => setTimeout(() => report(), 500), true);

  report(true);
  const poll = setInterval(() => {
    report();
    if (++tries >= MAX_TRIES) clearInterval(poll);
  }, 1500);
})();
