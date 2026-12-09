package main

// Тексты помощника и установщика (ru, en). %s, %d, %v — подстановки fmt.
// Добавить язык: ещё один словарь в messages с теми же ключами (проверяется тестом).
// Длинных тире в текстах нет (тоже проверяется тестом).

import (
	"fmt"
	"strings"
)

var messages = map[string]map[string]string{
	"ru": {
		// ---- ответы расширению
		"notConfigured":   "Помощник SaveItLocal не настроен (%v). Запустите SaveItLocal-Setup.exe ещё раз",
		"badMessage":      "Некорректное сообщение: %s",
		"alreadyRunning":  "Загрузка уже идёт",
		"liveNothing":     "Эфир не записан: yt-dlp не успел ничего сохранить",
		"helperPanic":     "Ошибка помощника: %v",
		"unknownCommand":  "Неизвестная команда: %s",
		"badOutDir":       "Некорректная папка для загрузок. Выберите её заново в настройках расширения",
		"outDirMissing":   "Папка «%s» не найдена. Выберите другую в настройках расширения",
		"outDirCreate":    "Не удалось создать папку для загрузок: %s",
		"badURL":          "Через yt-dlp можно скачивать только ссылки http и https",
		"cookieWrite":     "Не удалось записать cookie: %s",
		"ytdlpStart":      "Не удалось запустить yt-dlp: %s",
		"fileMissing":     "yt-dlp сообщил об успехе, но готовый файл не найден в %s",
		"details":         " (подробности: %s)",
		"formatsTimeout":  "yt-dlp слишком долго получал список форматов",
		"formatsBad":      "yt-dlp вернул некорректный список форматов",
		"exitCode":        "yt-dlp завершился с кодом %d",
		"hint":            ". Причина по словам yt-dlp: %s",
		"revealMissing":   "Файл не найден. Возможно, его переместили или удалили",
		"revealFailed":    "Не удалось открыть Проводник: %s",
		"explorerOnlyWin": "Проводник есть только в Windows",
		"pickerFailed":    "Не удалось открыть диалог выбора папки: %s",
		"pickerOnlyWin":   "Диалог выбора папки есть только в Windows",
		"pickerBadFolder": "Эту папку выбрать нельзя: %s",
		"pickerTitle":     "SaveItLocal: папка для загрузок через yt-dlp",
		"hostDescription": "SaveItLocal: загрузка с YouTube через yt-dlp",
		// ---- установщик
		"setupTitle":        "SaveItLocal: установка помощника для загрузки с YouTube",
		"setupFolder":       "Папка: %s",
		"setupError":        "Ошибка (%s): %v",
		"setupCheckNet":     "Проверьте подключение к интернету и запустите установку ещё раз.",
		"step1":             "[1/5] Копирую файлы",
		"step2":             "[2/5] Скачиваю компоненты (yt-dlp, ffmpeg, deno) с GitHub",
		"step3":             "[3/5] Настраиваю",
		"step4":             "[4/5] Регистрирую помощник в браузерах (Chrome, Brave, Edge, Vivaldi, Opera)",
		"step5":             "[5/5] Готово!",
		"depSkipped":        "  %s: пропущен (проверочная установка)",
		"depPresent":        "  %s: уже установлен",
		"depProgress":       "  %s: %.1f из %.1f МБ (%d%%)   ",
		"depProgressNoSize": "  %s: %.1f МБ   ",
		"depDone":           "  %s: готово, контрольная сумма совпала",
		"registrySkipped":   "  реестр не изменён (проверочная установка)",
		"addExtension":      "Осталось добавить расширение в браузер, сейчас откроется инструкция.",
		"pathCopied":        "Путь к папке расширения уже скопирован в буфер обмена:\n  %s",
		"pressEnter":        "Нажмите Enter, чтобы закрыть окно…",
		"stepFolders":       "папки",
		"stepCopy":          "копирование программы",
		"stepExtension":     "файлы расширения",
		"stepManifest":      "манифест помощника",
		"stepRegistry":      "реестр",
		"stepUninstall":     "запись в «Приложения»",
		"checksums":         "контрольные суммы",
		"checksumMissing":   "в файле контрольных сумм нет %s",
		"checksumMismatch":  "контрольная сумма не совпала (ожидалась %s…, получена %s…)",
		"archiveEmpty":      "в архиве нет нужных файлов",
		"uninstallConfirm":  "Удалить SaveItLocal (помощник для загрузки с YouTube)?\n\nСкачанные видео останутся на месте.",
		"onlyWindows":       "Установщик SaveItLocal работает только в Windows (для WSL используйте tools/wsl-host/install.sh).",
	},
	"en": {
		"notConfigured":     "The SaveItLocal helper is not set up (%v). Run SaveItLocal-Setup.exe again",
		"badMessage":        "Invalid message: %s",
		"alreadyRunning":    "A download is already running",
		"liveNothing":       "Nothing was recorded: yt-dlp had not saved any of the stream yet",
		"helperPanic":       "Helper error: %v",
		"unknownCommand":    "Unknown command: %s",
		"badOutDir":         "Invalid download folder. Choose it again in the extension settings",
		"outDirMissing":     "Folder \"%s\" not found. Choose another one in the extension settings",
		"outDirCreate":      "Could not create the download folder: %s",
		"badURL":            "Only http and https links can be downloaded with yt-dlp",
		"cookieWrite":       "Could not write cookies: %s",
		"ytdlpStart":        "Could not start yt-dlp: %s",
		"fileMissing":       "yt-dlp reported success, but the file was not found in %s",
		"details":           " (details: %s)",
		"formatsTimeout":    "yt-dlp took too long to get the format list",
		"formatsBad":        "yt-dlp returned an invalid format list",
		"exitCode":          "yt-dlp exited with code %d",
		"hint":              ". yt-dlp gives the reason: %s",
		"revealMissing":     "File not found. It may have been moved or deleted",
		"revealFailed":      "Could not open File Explorer: %s",
		"explorerOnlyWin":   "File Explorer is only available on Windows",
		"pickerFailed":      "Could not open the folder picker: %s",
		"pickerOnlyWin":     "The folder picker is only available on Windows",
		"pickerBadFolder":   "This folder cannot be used: %s",
		"pickerTitle":       "SaveItLocal: folder for yt-dlp downloads",
		"hostDescription":   "SaveItLocal: YouTube downloads with yt-dlp",
		"setupTitle":        "SaveItLocal: installing the YouTube download helper",
		"setupFolder":       "Folder: %s",
		"setupError":        "Error (%s): %v",
		"setupCheckNet":     "Check your internet connection and run the installer again.",
		"step1":             "[1/5] Copying files",
		"step2":             "[2/5] Downloading components (yt-dlp, ffmpeg, deno) from GitHub",
		"step3":             "[3/5] Configuring",
		"step4":             "[4/5] Registering the helper in browsers (Chrome, Brave, Edge, Vivaldi, Opera)",
		"step5":             "[5/5] Done!",
		"depSkipped":        "  %s: skipped (test install)",
		"depPresent":        "  %s: already installed",
		"depProgress":       "  %s: %.1f of %.1f MB (%d%%)   ",
		"depProgressNoSize": "  %s: %.1f MB   ",
		"depDone":           "  %s: done, checksum matches",
		"registrySkipped":   "  registry not changed (test install)",
		"addExtension":      "Now add the extension to your browser: the instructions will open.",
		"pathCopied":        "The extension folder path is already in the clipboard:\n  %s",
		"pressEnter":        "Press Enter to close this window…",
		"stepFolders":       "folders",
		"stepCopy":          "copying the program",
		"stepExtension":     "extension files",
		"stepManifest":      "helper manifest",
		"stepRegistry":      "registry",
		"stepUninstall":     "Apps entry",
		"checksums":         "checksums",
		"checksumMissing":   "the checksum file has no entry for %s",
		"checksumMismatch":  "checksum mismatch (expected %s…, got %s…)",
		"archiveEmpty":      "the archive does not contain the needed files",
		"uninstallConfirm":  "Remove SaveItLocal (the YouTube download helper)?\n\nDownloaded videos will stay where they are.",
		"onlyWindows":       "The SaveItLocal installer works only on Windows (for WSL use tools/wsl-host/install.sh).",
	},
}

// normLang — «ru-RU» → «ru»; язык без словаря → английский.
func normLang(l string) string {
	base := strings.ToLower(strings.SplitN(strings.ReplaceAll(l, "_", "-"), "-", 2)[0])
	if _, ok := messages[base]; ok {
		return base
	}
	return "en"
}

// L — текст по ключу на языке lang (пустой — язык системы).
func L(lang, key string, args ...any) string {
	if lang == "" {
		lang = systemLang()
	}
	s, ok := messages[normLang(lang)][key]
	if !ok {
		if s, ok = messages["en"][key]; !ok {
			return key
		}
	}
	if len(args) > 0 {
		return fmt.Sprintf(s, args...)
	}
	return s
}
