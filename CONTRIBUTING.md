# Разработка SaveItLocal

Спасибо, что хотите помочь! Ниже всё, что нужно, чтобы собрать проект, проверить изменения и
прислать pull request.

## Что понадобится

| Инструмент | Зачем |
|---|---|
| Node.js 22+ | тесты расширения |
| Go 1.27+ | помощник и установщик для Windows (`helper/`) |
| Python 3.10+ | скрипт сборки, поддельный yt-dlp в тестах помощника |
| ffmpeg и ffprobe | по желанию: сквозной тест сборки HLS → MP4 (без них он пропускается) |

Сборка установщика для Windows работает из Linux, WSL и macOS (кросс-компиляция Go).

## Структура

```
extension/          расширение (Manifest V3), см. docs/ARCHITECTURE.md
  tests/            тесты на node:test, без браузера (chrome.* подменяется)
helper/             помощник на Go: Native Messaging хост + установщик в одном .exe
  payload/          что встраивается в .exe: инструкция, скрипт удаления, копия расширения
tools/wsl-host/     хост для разработки (WSL, Python) и поддельный yt-dlp для тестов
scripts/build.py    сборка всего в dist/
docs/               документация и скриншоты
```

## Запуск расширения из исходников

1. `chrome://extensions` → «Режим разработчика» → «Загрузить распакованное» → папка `extension/`
   (или `dist/SaveItLocal` после сборки).
2. После правок нажмите «обновить» на карточке расширения. ID постоянный (ключ `key` в
   `manifest.json`), поэтому настройки и доступ к помощнику сохраняются.

## Тесты

```bash
cd extension && node --test tests/*.test.mjs
```

```bash
cd helper && go vet ./... && go test -race ./...
```

```bash
python3 -m unittest discover -s tools/wsl-host/tests
```

Тесты не требуют браузера и сети: они проверяют разбор манифестов и данных плеера YouTube,
загрузку на локальном HTTP-сервере, паузу и очередь, логику service worker'а с подменённым
`chrome.*`, протокол помощника с поддельным yt-dlp. Тест с настоящими yt-dlp, ffmpeg и deno
запускается только с `SAVEITLOCAL_NET_TEST=1`.

Те же проверки запускает GitHub Actions на каждый push и pull request
(`.github/workflows/ci.yml`).

## Сборка

```bash
python3 scripts/build.py
```

В `dist/` появятся:

| Файл | Что это |
|---|---|
| `saveitlocal-<версия>.zip` | расширение для релиза и Chrome Web Store |
| `SaveItLocal/` | то же распакованным; обновляется на месте, достаточно нажать «обновить» в браузере |
| `SaveItLocal-Setup.exe` | установщик и помощник для Windows (если установлен Go) |
| `SaveItLocal-Remove.cmd` | скрипт удаления помощника |
| `wsl-host/` | помощник для WSL |

`--no-windows` пропускает установщик, `--no-dist` собирает только ZIP.

## Помощник для разработки в WSL

Если браузер в Windows, а разработка в WSL, yt-dlp можно запускать прямо в WSL (нужны node и
ffmpeg):

```bash
./tools/wsl-host/install.sh --dry-run
```

```bash
./tools/wsl-host/install.sh
```

Установщик ставит свежий yt-dlp в `~/.local/share/saveitlocal/venv`, создаёт в
`%LOCALAPPDATA%\SaveItLocal\` запускатель через `wsl.exe` и регистрирует хост для Chrome, Brave
и Edge. Удаление: `./tools/wsl-host/uninstall.sh`. Этот хост и помощник из
`SaveItLocal-Setup.exe` регистрируются под одним именем: работает тот, что установлен последним.

## Версии и релизы

- Версия расширения задаётся в `extension/manifest.json`, версия помощника в `hostVersion` из
  `helper/host.go`. Если меняется протокол помощника, увеличьте `hostVersion` и проверяйте её
  в расширении (`versionAtLeast`), чтобы со старым помощником новая функция не включалась.
- Каждое заметное изменение записывайте в `CHANGELOG.md`.
- Релиз собирается GitHub Actions по тегу `v<версия>` (`.github/workflows/release.yml`):
  тег должен совпадать с версией в `manifest.json`, описание релиза берётся из `CHANGELOG.md`.

## Как добавить язык

1. Скопируйте `extension/lib/locales/en.js` в `extension/lib/locales/<код>.js` и переведите.
2. Добавьте язык в `LANGS` и `LANG_NAMES` в `extension/lib/i18n.js`.
3. По желанию: `extension/_locales/<код>/messages.json` (название в магазине) и словарь в
   `helper/messages.go`.
4. `tests/i18n.test.mjs` и `go test` проверят, что ключи и подстановки совпадают с английским
   словарём. Длинные тире в текстах интерфейса не используются, это тоже проверяется.

## Pull request

- Одна задача на один pull request, с тестом на исправленную ошибку или новую функцию.
- Перед отправкой прогоните тесты расширения и помощника.
- Опишите, что изменилось и как это проверить; для изменений интерфейса приложите скриншот.
- Не добавляйте в репозиторий сборки (`dist/`), cookie, журналы и ключи (`*.pem`).
