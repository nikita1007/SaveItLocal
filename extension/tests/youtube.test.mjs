// Тесты чистого модуля lib/youtube.js: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLang } from '../lib/i18n.js';

setLang('ru'); // тесты проверяют русские тексты

import {
  parseYtPlayerResponse, buildYtItems, ytStreamInfo, stripYtRangeParams, ytStreamMatch,
  codecFamily, youtubeIdFromUrl, isYoutubeUrl,
} from '../lib/youtube.js';

// Сокращённые данные ровно в том виде, в каком их присылает yt-page.js
const PLAYER = {
  videoDetails: {
    videoId: 'dQw4w9WgXcQ',
    title: 'Rick Astley - Never Gonna Give You Up',
    author: 'Rick Astley',
    lengthSeconds: '212',
    isLive: false,
    thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg', width: 480, height: 360 }] },
  },
  streamingData: {
    hlsManifestUrl: '',
    formats: [
      { itag: 18, mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', bitrate: 500000, width: 640, height: 360, fps: 30, contentLength: '5000000', qualityLabel: '360p', audioQuality: 'AUDIO_QUALITY_LOW', url: 'https://rr1---sn-a.googlevideo.com/videoplayback?id=dQw4w9WgXcQ&itag=18&n=abc' },
      { itag: 22, mimeType: 'video/mp4; codecs="avc1.64001F, mp4a.40.2"', bitrate: 1500000, width: 1280, height: 720, fps: 30, contentLength: '15000000', qualityLabel: '720p', audioQuality: 'AUDIO_QUALITY_MEDIUM' }, // без url (cipher)
    ],
    adaptiveFormats: [
      { itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"', bitrate: 4000000, width: 1920, height: 1080, fps: 30, contentLength: '40000000', qualityLabel: '1080p' },
      { itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"', bitrate: 4000000, width: 1920, height: 1080, fps: 30, qualityLabel: 'дубль' },
      { itag: 248, mimeType: 'video/webm; codecs="vp9"', bitrate: 2500000, width: 1920, height: 1080, fps: 30, contentLength: '25000000', qualityLabel: '1080p' },
      { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, contentLength: '3000000', audioQuality: 'AUDIO_QUALITY_MEDIUM', url: 'https://rr1---sn-a.googlevideo.com/videoplayback?id=dQw4w9WgXcQ&itag=140&n=abc' },
      { itag: 251, mimeType: 'audio/webm; codecs="opus"', bitrate: 160000, contentLength: '3500000', audioQuality: 'AUDIO_QUALITY_MEDIUM', url: 'https://rr1---sn-a.googlevideo.com/videoplayback?id=dQw4w9WgXcQ&itag=251&n=abc' },
      { itag: 233, mimeType: 'application/x-mpegURL', bitrate: 0 },
    ],
  },
};

const GOOGLEVIDEO = 'https://rr3---sn-abc.googlevideo.com/videoplayback?expire=123&ei=x&ip=1.2.3.4&id=dQw4w9WgXcQ&itag=137&mime=video%2Fmp4&clen=40000000&range=0-1048575&rn=4&rbuf=0&n=deciphered&sig=SIGN';

test('parseYtPlayerResponse: метаданные ролика', () => {
  const meta = parseYtPlayerResponse(PLAYER);
  assert.equal(meta.videoId, 'dQw4w9WgXcQ');
  assert.equal(meta.title, 'Rick Astley - Never Gonna Give You Up');
  assert.equal(meta.duration, 212);
  assert.equal(meta.live, false);
  assert.match(meta.thumb, /hqdefault\.jpg$/);
  // m3u8 «формат» отбрасывается, дубли itag схлопываются
  assert.equal(meta.formats.length, 6);
  const v137 = meta.formats.filter((f) => f.itag === 137);
  assert.equal(v137.length, 1);
  assert.equal(v137[0].codecs, 'avc1.640028');
  assert.equal(v137[0].type, 'video');
  assert.equal(v137[0].progressive, false);
  assert.equal(meta.formats.find((f) => f.itag === 18).progressive, true);
  assert.equal(meta.formats.find((f) => f.itag === 140).type, 'audio');
});

test('parseYtPlayerResponse: пустой ответ и прямой эфир', () => {
  assert.equal(parseYtPlayerResponse(null), null);
  assert.equal(parseYtPlayerResponse({}), null);
  const live = parseYtPlayerResponse({
    videoDetails: { videoId: 'abc', title: 'live', isLive: true },
    streamingData: { hlsManifestUrl: 'https://manifest.googlevideo.com/api/manifest/hls_variant/x' },
  });
  assert.equal(live.live, true);
  assert.match(live.hlsUrl, /hls_variant/);
});

test('ytStreamInfo: подписанная ссылка и отбрасывание SABR', () => {
  const info = ytStreamInfo(GOOGLEVIDEO);
  assert.equal(info.itag, 137);
  assert.equal(info.gvId, 'dQw4w9WgXcQ');
  assert.equal(info.size, 40000000);
  assert.equal(info.mime, 'video/mp4');
  // параметры диапазона убраны, подпись и n сохранены
  assert.doesNotMatch(info.url, /range=|rn=|rbuf=/);
  assert.match(info.url, /n=deciphered/);
  assert.match(info.url, /sig=SIGN/);

  assert.equal(ytStreamInfo(GOOGLEVIDEO.replace('itag=137', 'itag=137') + '&ump=1&srfvp=1'), null);
  assert.equal(ytStreamInfo('https://example.com/videoplayback?id=x&itag=18'), null);
  assert.equal(ytStreamInfo('https://rr3---sn-abc.googlevideo.com/videoplayback?id=x'), null);
});

test('stripYtRangeParams не перекодирует остальные параметры', () => {
  assert.equal(
    stripYtRangeParams('https://h.com/videoplayback?a=1&range=0-5&b=%2F%2F&rn=3'),
    'https://h.com/videoplayback?a=1&b=%2F%2F',
  );
  assert.equal(stripYtRangeParams('https://h.com/videoplayback?range=0-5'), 'https://h.com/videoplayback');
});

test('buildYtItems: ссылки из перехвата, аудио-компаньон и недоступные качества', () => {
  const meta = parseYtPlayerResponse(PLAYER);
  const observed = { 137: { url: ytStreamInfo(GOOGLEVIDEO).url, size: 40000000, mime: 'video/mp4' } };
  const items = buildYtItems(meta, observed);

  const v137 = items.find((i) => i.itag === 137 && i.mediaType === 'video');
  assert.equal(v137.needsPlay, false);
  assert.equal(v137.size, 40000000);
  assert.equal(v137.label, '1080p');
  // аудио берётся из метаданных (mp4a), а не из opus
  assert.equal(v137.audioItag, 140);
  assert.match(v137.audioUrl, /itag=140/);
  assert.equal(v137.audioSize, 3000000);
  assert.equal(v137.estSize, 43000000);

  // 720p есть только в метаданных без url → нужно включить качество в плеере
  const v22 = items.find((i) => i.itag === 22);
  assert.equal(v22.needsPlay, true);
  assert.equal(v22.url, '');

  // 18 (progressive) качается без отдельной дорожки звука
  const v18 = items.find((i) => i.itag === 18);
  assert.equal(v18.muxed, true);
  assert.equal(v18.audioUrl, '');
  assert.equal(v18.url.includes('n=abc'), true);

  // 1080p avc и 1080p vp9 — разные варианты, дубли не появляются
  assert.equal(items.filter((i) => i.mediaType === 'video' && i.height === 1080).length, 2);

  // аудио-варианты: по одному на кодек
  const audios = items.filter((i) => i.mediaType === 'audio');
  assert.deepEqual(audios.map((a) => a.itag).sort(), [140, 251]);
  assert.equal(audios.every((a) => a.audioOnly && !a.needsPlay), true);
});

test('buildYtItems: эфир не даёт обычных вариантов', () => {
  const meta = parseYtPlayerResponse({
    videoDetails: { videoId: 'live1', isLive: true },
    streamingData: { hlsManifestUrl: 'https://m.googlevideo.com/api/manifest/hls_variant/x' },
  });
  assert.deepEqual(buildYtItems(meta, {}), []);
});

test('вспомогательные функции', () => {
  assert.equal(codecFamily('mp4a.40.2'), 'AAC');
  assert.equal(codecFamily('av01.0.08M.08'), 'AV1');
  assert.equal(codecFamily('unknown'), '');
  assert.equal(isYoutubeUrl('https://music.youtube.com/watch?v=x'), true);
  assert.equal(isYoutubeUrl('https://notyoutube.com/'), false);
  assert.equal(youtubeIdFromUrl('https://www.youtube.com/watch?v=abcDEF12345'), 'abcDEF12345');
  assert.equal(youtubeIdFromUrl('https://www.youtube.com/shorts/xyz987'), 'xyz987');
  assert.equal(youtubeIdFromUrl('https://youtu.be/abcDEF12345?t=10'), 'abcDEF12345');
});

test('ytStreamMatch: id googlevideo не равен videoId — сверка по gvId, clen и dur', () => {
  const meta = parseYtPlayerResponse({
    videoDetails: { videoId: 'dQw4w9WgXcQ', lengthSeconds: '212' },
    streamingData: {
      adaptiveFormats: [
        { itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"', contentLength: '40000000', approxDurationMs: '212345', gvId: 'o-PLAYER' },
        { itag: 248, mimeType: 'video/webm; codecs="vp9"', approxDurationMs: '212345' },
      ],
    },
  });
  assert.deepEqual(meta.gvIds, ['o-PLAYER']);
  const gv = (q) => ytStreamInfo(`https://rr1---sn-a.googlevideo.com/videoplayback?${q}`);

  assert.equal(ytStreamMatch(meta, gv('id=o-PLAYER&itag=999')), 'id', 'gvId из данных плеера — надёжная привязка');
  assert.equal(ytStreamMatch(meta, gv('id=o-OTHER&itag=137&clen=40000000')), 'size');
  assert.equal(ytStreamMatch(meta, gv('id=o-AD&itag=137&clen=1234567&dur=15.0')), '', 'реклама с тем же itag — чужая дорожка');
  assert.equal(ytStreamMatch(meta, gv('id=o-OTHER&itag=248&dur=212.300')), 'dur');
  assert.equal(ytStreamMatch(meta, gv('id=o-AD&itag=248&dur=30.0')), '');
  assert.equal(ytStreamMatch(meta, gv('id=o-OTHER&itag=18&clen=5')), '', 'такого формата у ролика нет');
});
