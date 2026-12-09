# Сторонние компоненты

## libav.js 6.5.7.1 (вариант h264-aac-mp3)

Файлы: `lib/libav/libav-6.5.7.1-h264-aac-mp3.wasm.mjs`, `lib/libav/libav-6.5.7.1-h264-aac-mp3.wasm.wasm`

FFmpeg/libav, скомпилированные в WebAssembly. Используются только для сборки дорожек
(`ffmpeg -c copy`), перекодирования нет.

- Лицензия: GNU Lesser General Public License v2.1 (полный текст лицензии и
  уведомления об авторских правах FFmpeg, LAME, libvpx и других включённых
  библиотек находятся в начале файла `libav-6.5.7.1-h264-aac-mp3.wasm.mjs`).
- Исходный код: https://github.com/Yahweasel/libav.js (libav.js) и https://ffmpeg.org (FFmpeg).
- Библиотека подключается как отдельный модуль без изменений. Её можно заменить
  другой совместимой сборкой libav.js: замените оба файла в `lib/libav/` и путь в `lib/mux-worker.js`.
