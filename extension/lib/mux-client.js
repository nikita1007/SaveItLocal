// Клиент Worker сборки. libav работает в отдельном Worker (lib/mux-worker.js): у попапа и offscreen-документа один
// поток, и сборка большого файла в нём «вешала» окно расширения. Здесь — объект с тем же
// интерфейсом, что у libav (writeFile/ffmpeg/readFile/unlink/terminate), который пересылает
// вызовы в Worker. Массивы передаются без копирования: после writeFile исходный массив пуст.
export async function workerLibav(workerUrl) {
  const worker = new Worker(workerUrl, { type: 'module' });
  const pending = new Map();
  let seq = 0;
  let dead = null;
  const failAll = (err) => {
    dead ||= err;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  worker.onmessage = ({ data }) => {
    const p = pending.get(data?.id);
    if (!p) return;
    pending.delete(data.id);
    if (data.ok) p.resolve(data.result);
    else p.reject(new Error(data.error));
  };
  worker.onerror = (e) => {
    e.preventDefault?.();
    failAll(new Error(e.message || 'mux worker failed'));
  };
  const call = (op, args, transfer = []) => new Promise((resolve, reject) => {
    if (dead) return reject(dead);
    const id = ++seq;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, op, args }, transfer);
  });
  const whole = (a) => a.byteOffset === 0 && a.byteLength === a.buffer.byteLength;
  return {
    writeFile: (name, data) => call('writeFile', [name, data], whole(data) ? [data.buffer] : []),
    ffmpeg: (...args) => call('ffmpeg', args),
    readFile: (name) => call('readFile', [name]),
    unlink: (name) => call('unlink', [name]),
    terminate: () => {
      worker.terminate();
      failAll(new Error('mux worker terminated'));
    },
  };
}
