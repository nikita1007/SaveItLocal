// Ускоренные часы для ffmpeg из libav.
//
// Сборка libav без потоков: ffmpeg, когда очередной пакет «ещё не готов», делает usleep(10 мс),
// а usleep в wasm без потоков — пустой цикл, который сверяет performance.now(). Так на каждый
// пакет уходит 10 мс: 600 МБ видео собирались почти 4 минуты, и всё это время процесс
// расширения был занят. Ставим только внутри Worker сборки: каждый вызов сдвигает часы
// на stepMs, и ожидание заканчивается за несколько вызовов. Время в ffmpeg нужно только для
// статистики, на содержимое файла (-c copy) оно не влияет.
export function speedUpClock(scope = globalThis, stepMs = 1) {
  const perf = scope.performance;
  const real = perf.now.bind(perf);
  let skew = 0;
  perf.now = () => real() + (skew += stepMs);
  return () => {
    delete perf.now; // вернуть метод прототипа
  };
}
