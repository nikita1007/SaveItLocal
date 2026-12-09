"""Описание релиза: раздел версии из CHANGELOG.md и короткая инструкция по установке.

    python3 scripts/release_notes.py 1.2.0 > release-notes.md
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
version = sys.argv[1]
text = open(os.path.join(ROOT, 'CHANGELOG.md'), encoding='utf-8').read()
m = re.search(rf'^## {re.escape(version)}\s*$(.*?)(?=^## |\Z)', text, re.M | re.S)
if not m:
    sys.exit(f'В CHANGELOG.md нет раздела «## {version}»')

print(m.group(1).strip())
print(f'''
## Установка

| Файл | Что это |
|---|---|
| `saveitlocal-{version}.zip` | расширение: распакуйте и загрузите через «Загрузить распакованное» на странице расширений |
| `SaveItLocal-Setup.exe` | помощник для Windows: YouTube и другие сайты через yt-dlp (по желанию) |
| `SaveItLocal-Remove.cmd` | полное удаление помощника |
| `SHA256SUMS.txt` | контрольные суммы файлов |

Подробная инструкция: [docs/INSTALL.md](../../blob/v{version}/docs/INSTALL.md).''')
