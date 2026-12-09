// Offscreen-документ: выполняет загрузку HLS/DASH и сборку файла, отдаёт blob: URL в service worker.
import { runJob, blobParts, Pauser } from './lib/engine.js';
import { setLang } from './lib/i18n.js';
import { workerLibav } from './lib/mux-client.js';

globalThis._LOG = true; // включает вывод ffmpeg в консоль офскрина (для отладки)

const loadLibav = () => workerLibav(new URL('./lib/mux-worker.js', import.meta.url));

// сборка в ffmpeg — по одной за раз (ограничиваем пиковое потребление памяти)
let muxChain = Promise.resolve();
function serializedLoadLibav() {
  let release;
  const prev = muxChain;
  muxChain = new Promise((r) => (release = r));
  return prev.then(async () => {
    let av;
    try {
      av = await loadLibav();
    } catch (e) {
      release();
      throw e;
    }
    const terminate = av.terminate?.bind(av);
    av.terminate = () => {
      try {
        terminate?.();
      } finally {
        release();
      }
    };
    return av;
  });
}

const jobs = new Map(); // jobId -> { controller, stop }

function send(msg) {
  return chrome.runtime.sendMessage(msg).catch(() => {});
}

async function start(spec) {
  setLang(spec.lang); // ошибки движка — на языке интерфейса расширения
  const controller = new AbortController();
  const entry = { controller, stop: false, pauser: new Pauser() };
  jobs.set(spec.jobId, entry);
  try {
    const result = await runJob(spec, {
      signal: controller.signal,
      stopRequested: () => entry.stop,
      pauser: spec.live ? null : entry.pauser,
      onProgress: (progress) => send({ cmd: 'jobProgress', jobId: spec.jobId, progress }),
      loadLibav: serializedLoadLibav,
    });
    if (controller.signal.aborted) return;
    const files = result.files.map((f) => {
      const mime = f.ext === 'mp4' ? 'video/mp4' : f.ext === 'm4a' ? 'audio/mp4' : 'application/octet-stream';
      // из кусков: Blob из одного массива больше 2 ГБ браузер не создаёт
      const blob = new Blob(blobParts(f.parts), { type: mime });
      return { blobUrl: URL.createObjectURL(blob), ext: f.ext, suffix: f.suffix, size: blob.size };
    });
    await send({ cmd: 'jobFinished', jobId: spec.jobId, files });
  } catch (e) {
    if (controller.signal.aborted) return;
    console.error(e);
    await send({ cmd: 'jobFailed', jobId: spec.jobId, error: e?.message || String(e), code: e?.code || '' });
  } finally {
    jobs.delete(spec.jobId);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;
  switch (msg.cmd) {
    case 'start':
      start(msg.spec);
      break;
    case 'cancel': {
      const j = jobs.get(msg.jobId);
      j?.controller.abort();
      break;
    }
    case 'pause':
      jobs.get(msg.jobId)?.pauser.pause();
      break;
    case 'resume':
      jobs.get(msg.jobId)?.pauser.resume();
      break;
    case 'stop': {
      const j = jobs.get(msg.jobId);
      if (j) j.stop = true;
      break;
    }
    case 'revoke':
      try {
        URL.revokeObjectURL(msg.blobUrl);
      } catch { /* */ }
      break;
  }
  sendResponse({ ok: true });
  return false;
});
