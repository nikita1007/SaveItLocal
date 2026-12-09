// Content script: ищет <video>/<audio>/og:video на странице и сообщает фону,
// а также пересылает данные плеера YouTube из MAIN-мира (yt-page.js).
(() => {
  if (window.__saveItLocalInjected) return;
  window.__saveItLocalInjected = true;

  const isTop = window === window.top;
  // yt-page.js внедряется только в верхний фрейм youtube.com (см. manifest.json)
  const isYoutube = isTop && /(^|\.)youtube\.com$/i.test(location.hostname);

  // ---------------------------------------------------------------- YouTube

  // yt-page.js живёт в MAIN-мире и общается только через postMessage. Слушаем только
  // на YouTube: иначе любая страница могла бы подсунуть «данные плеера» со своими
  // ссылками, и расширение качало бы их с куками пользователя.
  if (isYoutube) {
    window.addEventListener('message', (e) => {
      if (e.source !== window || e.origin !== location.origin) return;
      const d = e.data;
      if (!d || d.source !== 'saveitlocal' || d.type !== 'ytPlayer' || !d.data) return;
      try {
        chrome.runtime.sendMessage({ cmd: 'ytPlayer', data: d.data }).catch(() => {});
      } catch {
        /* расширение перезагружено */
      }
    });
  }

  if (isYoutube) {
    // просим страницу прислать данные плеера ещё раз (если отправила до нашей загрузки)
    try {
      window.postMessage({ source: 'saveitlocal', type: 'ytHello' }, location.origin);
    } catch {
      /* */
    }
  }
  const reported = new Set();
  let sentMeta = false;

  const abs = (u) => {
    try {
      return new URL(u, location.href).href;
    } catch {
      return '';
    }
  };

  function meta(prop) {
    const el = document.querySelector(`meta[property="${prop}"], meta[name="${prop}"]`);
    return el?.content ? abs(el.content) : '';
  }

  function scan() {
    const media = [];
    const push = (u) => {
      u = abs(u);
      if (!u || !/^https?:/i.test(u) || reported.has(u)) return;
      reported.add(u);
      media.push({ url: u });
    };
    for (const el of document.querySelectorAll('video, audio')) {
      push(el.currentSrc);
      push(el.getAttribute('src') || '');
      for (const s of el.querySelectorAll('source[src]')) push(s.getAttribute('src'));
    }
    for (const p of ['og:video', 'og:video:url', 'og:video:secure_url', 'twitter:player:stream']) {
      const u = meta(p);
      if (u && /\.(mp4|webm|m4v|mov|m3u8|mpd)(\?|$)/i.test(u)) push(u);
    }

    let thumb = '';
    if (isTop && !sentMeta) {
      thumb = meta('og:image') || meta('twitter:image') || document.querySelector('video[poster]')?.poster || '';
    }
    if (!media.length && (sentMeta || !isTop)) return;
    sentMeta = true;
    try {
      chrome.runtime.sendMessage({ cmd: 'pageMedia', media, thumb, isTop, title: isTop ? document.title : '' }).catch(() => {});
    } catch {
      // расширение перезагружено — контекст недействителен
      observer.disconnect();
    }
  }

  let timer = null;
  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      scan();
    }, 1200);
  };

  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
  document.addEventListener('loadstart', schedule, true);
  document.addEventListener('play', schedule, true);
  scan();
})();
