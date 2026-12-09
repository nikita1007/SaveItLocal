# Политика конфиденциальности — SaveItLocal

_Действует с 9 ноября 2026 г._

SaveItLocal — расширение браузера для скачивания видео и аудио, которые открытая страница загружает сама.

## Какие данные обрабатываются

- **Адреса медиафайлов и манифестов (HLS/DASH)**, которые загружает открытая вкладка, а также заголовки `Referer`/`Origin` этих запросов. Они нужны, чтобы показать список доступных видео и скачать их так же, как это делает страница.
- **На YouTube** — те же адреса дорожек `googlevideo` и данные плеера (название, длительность, список качеств). Расширение не обращается к вашему аккаунту и истории просмотров и ничего не отправляет на сторонние серверы; ссылки остаются в памяти браузера.
- **Заголовок и превью страницы.** Используются для имени файла и отображения в окне расширения.
- **Настройки расширения** (качество, подпапка и т.п.).
- **Cookie сайта, с которого идёт загрузка, и только если вы сами нажали «Скачать через yt-dlp».**
  Эта функция работает только после того, как вы отдельно установили на свой компьютер
  помощник SaveItLocal (`SaveItLocal-Setup.exe`), который запускает программу yt-dlp.
  Расширение передаёт ссылку на видео и cookie этого сайта помощнику **на том же компьютере**
  (через Native Messaging браузера), чтобы yt-dlp скачал видео так же, как его видите вы.
  Cookie других сайтов не передаются. Помощник записывает cookie во временный файл, доступный
  только вашей учётной записи, и удаляет его, как только yt-dlp завершится. Дальше yt-dlp сам
  обращается к серверам этого сайта.

## Где хранятся данные

Все данные обрабатываются **только локально в вашем браузере**:

- список найденных медиа и загрузок хранится в `chrome.storage.session` и удаляется при закрытии браузера;
- настройки хранятся в `chrome.storage.local`;
- скачанные файлы сохраняются в папку загрузок браузера.

## Чего расширение не делает

- Не отправляет никакие данные разработчику или третьим лицам.
- Не использует аналитику, рекламу, трекеры или удалённый код.
- Не собирает историю просмотров, платёжные или персональные данные. Cookie сайтов
  (см. выше) не сохраняются расширением и не покидают ваш компьютер.
- Не продаёт и не передаёт данные.

Сетевые запросы расширение делает только к тем серверам, с которых страница сама загружает выбранное вами видео, и только когда вы нажимаете «Скачать». При загрузке через yt-dlp запросы к YouTube делает эта программа на вашем компьютере.

## Контакты

По вопросам о конфиденциальности: <укажите ваш e-mail или ссылку на страницу поддержки>

---

# Privacy Policy — SaveItLocal (English)

SaveItLocal processes media URLs, request `Referer`/`Origin` headers, and page titles **locally in your browser only** to list and download media that the current page loads. Session data is kept in `chrome.storage.session` (cleared when the browser closes), and settings are kept in `chrome.storage.local`. Only if you click "Download with yt-dlp" (which requires separately installing the local SaveItLocal helper with yt-dlp), the extension passes the video link and the cookies of that video's site to the helper on the same computer via the browser's Native Messaging; cookies of other sites are not passed. The helper keeps them in a temporary owner-only file and deletes it as soon as yt-dlp exits. No data is sent to the developer or any third party. There is no analytics, advertising, tracking or remote code. Network requests go only to the servers hosting the media you choose to download.

Contact: <your e-mail or support page>
