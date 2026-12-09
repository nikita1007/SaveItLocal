@echo off & chcp 65001 >nul & set "SIL_SELF=%~f0" & set "SIL_ARGS=%*" & cd /d "%TEMP%" & powershell -NoProfile -ExecutionPolicy Bypass -Command "$t=[IO.File]::ReadAllText($env:SIL_SELF,[Text.Encoding]::UTF8); Invoke-Expression $t.Substring($t.IndexOf('#PS'+'BEGIN'))" & exit /b
#PSBEGIN
# SaveItLocal: полное удаление помощника для Windows.
#
#   SaveItLocal-Remove.cmd           удалить (с подтверждением)
#   SaveItLocal-Remove.cmd /quiet    без вопросов и паузы в конце
#   SaveItLocal-Remove.cmd /dryrun   только показать, что будет удалено
#   /gui                             итог в окне сообщения (так вызывает «Приложения» Windows)
#
# Удаляет: процессы, запущенные из папки SaveItLocal (помощник, yt-dlp, ffmpeg, deno),
# ключи помощника в реестре для всех браузеров, запись в «Приложениях», временные файлы
# saveitlocal-* и папку %LOCALAPPDATA%\SaveItLocal. Скачанные видео не удаляет.
# Весь скрипт в первой строке .cmd: если папка со скриптом удалится, cmd не споткнётся.

$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$opts = "$env:SIL_ARGS"
$quiet = $opts -match '(?i)(^|\s)[/-]quiet\b'
$gui = $opts -match '(?i)(^|\s)[/-]gui\b'
$dry = ($opts -match '(?i)(^|\s)[/-]dryrun\b') -or [bool]$env:SAVEITLOCAL_DRYRUN
# Язык: как у установщика (первый в списке языков пользователя). Get-UICulture не годится:
# после chcp 65001 Windows PowerShell 5.1 сообщает en-US. SIL_LANG передаёт «Приложения».
$tag = $env:SIL_LANG
if (-not $tag) {
  try { $tag = (Get-WinUserLanguageList -ErrorAction Stop)[0].LanguageTag }
  catch { $tag = [Globalization.CultureInfo]::InstalledUICulture.Name }
}
$ru = $tag -like 'ru*'
function T([string]$r, [string]$e) { if ($ru) { $r } else { $e } }

# SAVEITLOCAL_INSTALL_DIR и SAVEITLOCAL_NO_REGISTRY нужны только для проверки скрипта
$dir = if ($env:SAVEITLOCAL_INSTALL_DIR) { $env:SAVEITLOCAL_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'SaveItLocal' }
$dir = $dir.TrimEnd('\')
$keys = @(
  'Software\Google\Chrome', 'Software\Chromium', 'Software\BraveSoftware\Brave-Browser',
  'Software\Microsoft\Edge', 'Software\Vivaldi', 'Software\Opera Software'
) | ForEach-Object { "HKCU:\$_\NativeMessagingHosts\com.saveitlocal.ytdlp" }
$keys += 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\SaveItLocal'
if ($env:SAVEITLOCAL_NO_REGISTRY) { $keys = @() }

$done = New-Object System.Collections.Generic.List[string]
$failed = New-Object System.Collections.Generic.List[string]
function Step([string]$text, [scriptblock]$action) {
  if ($dry) { Write-Host "  [dry-run] $text"; return }
  try { & $action; Write-Host "  $text"; $done.Add($text) }
  catch { Write-Host "  $text : $($_.Exception.Message)" -ForegroundColor Red; $failed.Add($text) }
}

Write-Host (T 'SaveItLocal: удаление помощника' 'SaveItLocal: removing the helper')
Write-Host ((T 'Папка: ' 'Folder: ') + $dir)
if (-not $quiet -and -not $dry -and -not $gui) {
  $answer = Read-Host (T 'Удалить SaveItLocal? Скачанные видео останутся на месте (y/n)' 'Remove SaveItLocal? Downloaded videos will stay (y/n)')
  if ($answer -notmatch '^(y|yes|д|да)$') { Write-Host (T 'Отменено.' 'Cancelled.'); exit }
}

# 1. процессы из папки SaveItLocal (помощник и запущенные им yt-dlp, ffmpeg, deno)
$prefix = $dir + '\'
Get-Process -ErrorAction SilentlyContinue |
  Where-Object { $_.Id -ne $PID -and $_.Path -and $_.Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) } |
  ForEach-Object {
    $p = $_
    Step ((T 'Остановлен процесс ' 'Stopped process ') + "$($p.ProcessName) (PID $($p.Id))") { Stop-Process -Id $p.Id -Force -ErrorAction Stop }
  }
if (-not $dry) { Start-Sleep -Milliseconds 700 }  # дать Windows освободить файлы

# 2. реестр: регистрация помощника в браузерах и запись в «Приложениях»
foreach ($k in $keys) {
  if (Test-Path $k) { Step ((T 'Удалён ключ реестра ' 'Removed registry key ') + $k) { Remove-Item -Path $k -Recurse -Force -ErrorAction Stop } }
}

# 3. временные файлы помощника (cookie удаляются сразу после загрузки, но на всякий случай)
Get-ChildItem -LiteralPath $env:TEMP -Filter 'saveitlocal-*' -File -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -ne $env:SIL_SELF } |
  ForEach-Object {
    $f = $_
    Step ((T 'Удалён временный файл ' 'Removed temporary file ') + $f.Name) { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction Stop }
  }

# 4. папка программы
if (Test-Path -LiteralPath $dir) {
  Step ((T 'Удалена папка ' 'Removed folder ') + $dir) {
    for ($i = 0; $i -lt 5 -and (Test-Path -LiteralPath $dir); $i++) {
      Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
      if (Test-Path -LiteralPath $dir) { Start-Sleep -Seconds 1 }
    }
    if (Test-Path -LiteralPath $dir) { throw (T 'часть файлов занята другой программой' 'some files are in use by another program') }
  }
}

$extNote = T "Само расширение удалите на странице расширений браузера (chrome://extensions, brave://extensions или edge://extensions). Скачанные видео не удалены." `
             "Remove the extension itself on the browser's extensions page (chrome://extensions, brave://extensions or edge://extensions). Downloaded videos were not removed."
if ($dry) {
  $summary = T 'Проверка завершена, ничего не удалено.' 'Dry run finished, nothing was removed.'
} elseif ($failed.Count -gt 0) {
  $summary = (T 'Удалено не всё. Закройте браузер и запустите удаление ещё раз: ' 'Not everything was removed. Close the browser and run the removal again: ') + ($failed -join '; ')
} elseif ($done.Count -eq 0) {
  $summary = T 'SaveItLocal не найден, удалять нечего.' 'SaveItLocal was not found, nothing to remove.'
} else {
  $summary = T 'SaveItLocal удалён.' 'SaveItLocal has been removed.'
}
Write-Host ''
Write-Host $summary
Write-Host $extNote
if ($gui) {
  Add-Type -AssemblyName PresentationFramework
  [void][System.Windows.MessageBox]::Show("$summary`n`n$extNote", 'SaveItLocal')
} elseif (-not $quiet) {
  Read-Host (T 'Нажмите Enter, чтобы закрыть окно' 'Press Enter to close this window') | Out-Null
}
# временная копия, которую запускает «Приложения» Windows, удаляет сама себя
# (cmd уже прочитал свою единственную строку, так что ему это не мешает)
if ((Split-Path -Leaf $env:SIL_SELF) -like 'saveitlocal-remove-*') {
  Remove-Item -LiteralPath $env:SIL_SELF -Force -ErrorAction SilentlyContinue
}
if ($failed.Count -gt 0) { exit 1 }
