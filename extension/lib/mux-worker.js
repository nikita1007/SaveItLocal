// Worker сборки файла: libav (ffmpeg в wasm) работает в своём потоке и не блокирует
// попап и offscreen-документ, у которых один общий поток. Протокол: { id, op, args } →
// { id, ok, result | error }; массивы передаются без копирования (transfer).
import { speedUpClock } from './fast-clock.js';

speedUpClock();

// libav.js, загруженный внутри Worker без глобального LibAV, считает себя «своим» Worker
// и ставит собственный onmessage: наши сообщения после первого уходили ему, и ffmpeg
// не отвечал никогда. Глобальный LibAV отключает этот режим (base не задаём: путь к wasm
// передаётся явно).
self.LibAV = {};

const DIR = new URL('./libav/', import.meta.url).href;
const LIBAV_MJS = DIR + 'libav-6.5.7.1-h264-aac-mp3.wasm.mjs';
const LIBAV_WASM = DIR + 'libav-6.5.7.1-h264-aac-mp3.wasm.wasm';
const OPS = new Set(['writeFile', 'ffmpeg', 'readFile', 'unlink']);

let avPromise = null;

self.onmessage = async ({ data }) => {
  const { id, op, args } = data || {};
  try {
    if (!OPS.has(op)) throw new Error(`unknown op ${op}`);
    avPromise ||= import(LIBAV_MJS).then((m) => m.default({ wasmurl: LIBAV_WASM }));
    const av = await avPromise;
    let result = await av[op](...args);
    const transfer = [];
    if (result instanceof Uint8Array) {
      if (result.byteOffset || result.byteLength !== result.buffer.byteLength) result = result.slice();
      transfer.push(result.buffer);
    }
    self.postMessage({ id, ok: true, result }, transfer);
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e?.message || e) });
  }
};
