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
  let lastUrl = location.href;
  let alive = true;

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

  // ---------------------------------------------------------------- Shadow DOM
  //
  // Плееры-веб-компоненты прячут <video> в shadow root: обычный querySelectorAll его не видит,
  // а MutationObserver и события loadstart/play из него не доходят до document. Поэтому
  // каждый найденный открытый shadow root наблюдаем отдельно.
  const roots = new WeakSet();

  function watchRoot(root) {
    if (roots.has(root)) return;
    roots.add(root);
    observer.observe(root, OBSERVE);
    root.addEventListener('loadstart', schedule, true);
    root.addEventListener('play', schedule, true);
  }

  /** Все <video>/<audio> документа, включая открытые shadow root (в том числе вложенные). */
  function mediaElements() {
    const out = [];
    const visit = (root) => {
      out.push(...root.querySelectorAll('video, audio'));
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let el = walker.nextNode(); el; el = walker.nextNode()) {
        if (el.shadowRoot) {
          watchRoot(el.shadowRoot);
          visit(el.shadowRoot);
        }
      }
    };
    visit(document);
    return out;
  }

  // ---------------------------------------------------------------- поиск

  function scan() {
    if (!alive || checkUrl()) return; // адрес сменился: искать будем после отрисовки маршрута
    const media = [];
    const push = (u) => {
      u = abs(u);
      if (!u || !/^https?:/i.test(u) || reported.has(u)) return;
      reported.add(u);
      media.push({ url: u });
    };
    for (const el of mediaElements()) {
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
      thumb = meta('og:image') || meta('twitter:image') || mediaElements().find((v) => v.poster)?.poster || '';
    }
    if (!media.length && (sentMeta || !isTop)) return;
    sentMeta = true;
    try {
      chrome.runtime.sendMessage({
        cmd: 'pageMedia', media, thumb, isTop, title: isTop ? document.title : '', pageUrl: isTop ? location.href : '',
      }).catch(() => {});
    } catch {
      stop(); // расширение перезагружено — контекст недействителен
    }
  }

  let timer = null;
  let timerAt = 0;
  /** Поиск через delay мс; более ранний запрос не откладывается более поздним. */
  function schedule(delay = 1200) {
    const at = Date.now() + (typeof delay === 'number' ? delay : 1200);
    if (timer && timerAt <= at) return;
    clearTimeout(timer);
    timerAt = at;
    timer = setTimeout(() => {
      timer = null;
      scan();
    }, at - Date.now());
  }

  // ---------------------------------------------------------------- переходы внутри SPA
  //
  // Сайт с клиентским рендерингом меняет адрес через history.pushState без перезагрузки:
  // скрипт остаётся тем же, и без сброса он молчал бы о видео, о которых уже сообщал на
  // прежней странице. После перехода забываем сообщённое и ищем заново, дав странице
  // отрисовать новый маршрут (иначе успели бы сообщить о видео уходящей страницы).
  const NAV_SCAN_DELAY = 1000;

  function restart() {
    reported.clear();
    sentMeta = false;
    clearTimeout(timer);
    timer = null;
    schedule(NAV_SCAN_DELAY);
  }

  /** true — адрес сменился, поиск перезапущен. */
  function checkUrl() {
    if (location.href === lastUrl) return false;
    lastUrl = location.href;
    restart();
    return true;
  }

  // ---------------------------------------------------------------- что сейчас играет
  //
  // Музыкальные сайты (YouTube Music, Яндекс Музыка, VK, SoundCloud…) заполняют Media Session
  // для кнопок управления в системе: исполнитель, название, альбом, обложка. Из этого
  // получается имя файла «Исполнитель - Трек» и теги. MediaSession — объект DOM, поэтому
  // изолированный мир content script видит те же данные, что и страница.
  let lastTrack = '';

  function nowPlaying() {
    let md = null;
    try {
      md = navigator.mediaSession?.metadata || null;
    } catch { /* */ }
    const str = (v) => (typeof v === 'string' ? v.trim().slice(0, 300) : '');
    const track = md ? { title: str(md.title), artist: str(md.artist), album: str(md.album), artwork: '' } : null;
    if (track) {
      // самая крупная обложка
      let best = 0;
      for (const a of Array.from(md.artwork || [])) {
        const src = abs(a?.src || '');
        if (!/^https?:/i.test(src)) continue;
        const size = Math.max(0, ...String(a.sizes || '').split(/\s+/).map((s) => parseInt(s, 10) || 0));
        if (!track.artwork || size > best) {
          track.artwork = src;
          best = size;
        }
      }
    }
    const sig = track?.title ? JSON.stringify(track) : '';
    if (sig === lastTrack) return;
    lastTrack = sig;
    if (!sig) return;
    try {
      chrome.runtime.sendMessage({ cmd: 'nowPlaying', track, pageUrl: location.href }).catch(() => {});
    } catch {
      stop();
    }
  }

  // pushState из изолированного мира не перехватить: адрес сверяем раз в секунду и по событиям
  const urlTimer = setInterval(() => {
    checkUrl();
    nowPlaying();
  }, 1000);
  window.addEventListener('popstate', checkUrl);
  window.addEventListener('hashchange', checkUrl);

  // фон заметил переход (в том числе во фрейме, адрес которого не менялся) и просит искать заново
  const onMessage = (msg) => {
    if (msg?.cmd !== 'saveitlocal:rescan') return;
    lastUrl = location.href;
    restart();
  };
  try {
    chrome.runtime.onMessage.addListener(onMessage);
  } catch { /* */ }

  function stop() {
    alive = false;
    observer.disconnect();
    clearInterval(urlTimer);
    clearTimeout(timer);
  }

  const OBSERVE = { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] };
  const observer = new MutationObserver(() => schedule());
  observer.observe(document.documentElement, OBSERVE);
  document.addEventListener('loadstart', () => schedule(), true);
  document.addEventListener('play', () => {
    schedule();
    setTimeout(nowPlaying, 300);
  }, true);
  scan();
})();
