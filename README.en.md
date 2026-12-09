<p align="center">
  <img src="extension/icons/icon128.png" width="96" height="96" alt="">
</p>

<h1 align="center">SaveItLocal</h1>

<p align="center">
  A Chrome, Brave and Edge extension that finds the video and audio on a page and saves them as a single file.<br>
  Everything runs on your computer: no accounts, subscriptions, limits or third-party servers.
</p>

<p align="center">
  <a href="../../releases/latest"><b>Download</b></a> ·
  <a href="docs/INSTALL.md">Installation (RU)</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture (RU)</a> ·
  <a href="CHANGELOG.md">Changelog (RU)</a> ·
  <a href="docs/PRIVACY.md">Privacy</a> ·
  <a href="README.md">Русский</a>
</p>

<p align="center">
  <img src="docs/images/en-media.png" width="380" alt="Media found on the page and the quality list">
  &nbsp;
  <img src="docs/images/en-jobs-dark.png" width="380" alt="Downloads: progress, pause, queue">
</p>

## Features

- **Finds media automatically.** The extension watches the tab's requests and lists everything
  the page loads: plain files, HLS and DASH streams, live streams, with every quality, codec
  and estimated size. The list updates live, including on sites that switch pages without a
  reload (SPAs) and for players inside Shadow DOM.
- **Builds streams into one MP4.** Segments are downloaded in parallel; video and audio are
  muxed by a bundled ffmpeg (WebAssembly, no re-encoding). HLS AES-128 is decrypted.
- **Records HLS live streams** until you press "Stop and save".
- **Queue and pause.** At most N downloads run at once (configurable), the rest wait in the
  queue. Any download can be paused and resumed where it stopped.
- **YouTube and 1000+ other sites via [yt-dlp](https://github.com/yt-dlp/yt-dlp).** With the
  Windows helper installed, every YouTube resolution is available, as well as Rutube and other
  sites yt-dlp supports. Files of any size are built into MP4 locally.
- **One-file helper installer** `SaveItLocal-Setup.exe`: no admin rights, checksum-verified
  dependencies, fully automatic removal.
- **English and Russian UI**, light and dark themes, `Alt+Shift+V` shortcut.

| Source | How it is downloaded |
|---|---|
| Plain files (MP4, WebM, MOV, MP3, M4A…) | by the browser's downloader |
| HLS (`.m3u8`), including AES-128 and fMP4 | parallel segments, muxed into MP4 |
| DASH (`.mpd`) | video and audio muxed into MP4 (fallback: MKV) |
| HLS live streams | recorded until stopped |
| YouTube | progressive formats in the browser; every quality and live recording via the yt-dlp helper |
| Other sites supported by yt-dlp | via the helper, MP4 of any size |
| Music (YouTube Music, SoundCloud, VK and others) | a track named "Artist - Title" with tags; YouTube Music via the helper, with cover art, optionally as MP3 |

## Installation

1. Download `saveitlocal-<version>.zip` from the [latest release](../../releases/latest) and
   unpack it into a permanent folder.
2. Open `chrome://extensions` (`brave://extensions`, `edge://extensions`), turn on
   "Developer mode", click "Load unpacked" and choose the unpacked folder.
3. For YouTube and other sites via yt-dlp (Windows only): download `SaveItLocal-Setup.exe`
   from the same release and run it. It downloads yt-dlp, ffmpeg and deno by itself.

> The installer is not code-signed, so Windows SmartScreen may warn about an unknown
> publisher: "More info" → "Run anyway". Checksums of the release files are published next to
> them (`SHA256SUMS.txt`).

To update, replace the folder contents with the new version and press "Reload" on the
extension card; run the new `SaveItLocal-Setup.exe` to update the helper. To remove the
helper, use Windows "Settings → Apps → SaveItLocal → Uninstall" or `SaveItLocal-Remove.cmd`.

## How it works

```
 Page ──requests──▶ background.js ──▶ popup: media and qualities
                        │
                        ├─▶ offscreen.js: downloads segments, muxes MP4 (ffmpeg in WebAssembly, in a Worker)
                        ├─▶ chrome.downloads: plain files
                        └─▶ Native Messaging ──▶ SaveItLocal helper ──▶ yt-dlp + ffmpeg
```

- The extension sends nothing to its own or anyone else's servers: requests go only to the
  site you opened, with the same `Referer`/`Origin` headers as the page.
- The helper is started by the browser only for the duration of a download and talks to the
  extension over stdin/stdout. It accepts only http(s) links and passes yt-dlp only the
  cookies of the site being downloaded.

## Limitations

- **DRM** (Widevine, PlayReady, FairPlay, SAMPLE-AES) is not circumvented: such videos are
  marked and cannot be downloaded. The same applies to music services that encrypt tracks
  with their own protection: the extension does not decrypt them.
- **YouTube** serves most qualities to the browser over SABR, which cannot be intercepted;
  without the helper only progressive formats (usually 360p) can be downloaded.
- Muxing in the browser happens in memory: streams over 2 GB are saved without muxing (`.ts`
  or separate tracks). Use yt-dlp for large files.
- DASH live streams are not supported.
- The helper exists for Windows only. On Linux and macOS the extension works without yt-dlp.

## Legal

SaveItLocal is meant for saving content you have the rights to: your own videos, content under
free licenses, recordings the rights holder allows. Downloading from some sites, including
YouTube, may violate their terms of service, and redistributing other people's content may
infringe copyright. You are responsible for how you use it. The project does not circumvent
DRM and is not affiliated with YouTube, Google or any other service mentioned.

## Development

```bash
cd extension && node --test tests/*.test.mjs   # extension tests (Node.js 22+)
cd helper && go test -race ./...               # helper tests (Go 1.27+, Python 3 for the fake yt-dlp)
python3 scripts/build.py                        # build the ZIP, the unpacked extension and SaveItLocal-Setup.exe into dist/
```

See [CONTRIBUTING.md](CONTRIBUTING.md) (in Russian) for the project layout, tests and adding
languages.

## License

The project code is licensed under [MIT](LICENSE). The bundled
[libav.js](https://github.com/Yahweasel/libav.js) build (FFmpeg) is LGPL-2.1, see
[extension/THIRD_PARTY_NOTICES.md](extension/THIRD_PARTY_NOTICES.md). yt-dlp, ffmpeg and deno
are not part of the repository: the installer downloads them from their official release pages.
