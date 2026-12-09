# Собирает всё, что выкладывается в релиз, в папку dist/:
#
#   dist/saveitlocal-<версия>.zip   расширение архивом (для GitHub Releases и Chrome Web Store)
#   dist/SaveItLocal/               то же расширение распакованным (для «Загрузить распакованное»)
#   dist/SaveItLocal-Setup.exe      установщик помощника для Windows (нужен Go)
#   dist/SaveItLocal-Remove.cmd     скрипт полного удаления помощника
#   dist/wsl-host/                  помощник через WSL (для разработки)
#   dist/УСТАНОВКА.md               инструкция (копия docs/INSTALL.md)
#
#   python3 scripts/build.py              всё
#   python3 scripts/build.py --no-dist    только ZIP
#   python3 scripts/build.py --no-windows без установщика для Windows
#
# dist/SaveItLocal — постоянная папка, из которой расширение загружено в браузер: она
# обновляется на месте (без смены пути и версии), так что после сборки достаточно нажать
# «обновить» на карточке расширения.
import json
import os
import shutil
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, '..'))
SRC = os.path.join(ROOT, 'extension')
DIST = os.path.join(ROOT, 'dist')
DIST_EXT = os.path.join(DIST, 'SaveItLocal')
DIST_HOST = os.path.join(DIST, 'wsl-host')
WSL_HOST = os.path.join(ROOT, 'tools', 'wsl-host')
HELPER = os.path.join(ROOT, 'helper')
HOST_FILES = ('saveitlocal_host.py', 'install.sh', 'uninstall.sh')

version = json.load(open(os.path.join(SRC, 'manifest.json'), encoding='utf-8'))['version']
zip_name = f'saveitlocal-{version}.zip'
os.makedirs(DIST, exist_ok=True)
out = os.path.join(DIST, zip_name)


def package_files():
    for dirpath, dirs, files in os.walk(SRC):
        # tests — только для разработки, в пакет не попадают
        dirs[:] = sorted(d for d in dirs if not d.startswith('.') and d != 'tests')
        for f in sorted(files):
            if f.startswith('.'):
                continue
            full = os.path.join(dirpath, f)
            yield full, os.path.relpath(full, SRC).replace(os.sep, '/')


files = list(package_files())
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for full, rel in files:
        z.write(full, rel)
print(out, os.path.getsize(out))

if '--no-dist' in sys.argv:
    sys.exit(0)

# Папку не пересоздаём, а обновляем содержимое: путь, по которому браузер загрузил
# расширение, остаётся тем же.
os.makedirs(DIST_EXT, exist_ok=True)
wanted = {rel for _, rel in files}
for dirpath, dirs, names in os.walk(DIST_EXT, topdown=False):
    for name in names:
        full = os.path.join(dirpath, name)
        if os.path.relpath(full, DIST_EXT).replace(os.sep, '/') not in wanted:
            os.remove(full)
    for d in dirs:
        full = os.path.join(dirpath, d)
        if not os.listdir(full):
            os.rmdir(full)
for full, rel in files:
    dest = os.path.join(DIST_EXT, rel)
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    shutil.copy2(full, dest)

for old in os.listdir(DIST):
    if old.startswith('saveitlocal-') and old.endswith('.zip') and old != zip_name:
        os.remove(os.path.join(DIST, old))

os.makedirs(DIST_HOST, exist_ok=True)
for name in HOST_FILES:
    shutil.copy2(os.path.join(WSL_HOST, name), os.path.join(DIST_HOST, name))
# прежнее имя этой папки
shutil.rmtree(os.path.join(DIST, 'native-host'), ignore_errors=True)
shutil.copy2(os.path.join(ROOT, 'docs', 'INSTALL.md'), os.path.join(DIST, 'УСТАНОВКА.md'))
print(DIST_EXT, f'обновлена (версия {version}, файлов: {len(files)})')

# Установщик для Windows (хост + установка в одном .exe) — если есть Go
if shutil.which('go') and '--no-windows' not in sys.argv:
    import subprocess
    subprocess.run([os.path.join(HELPER, 'build.sh')], check=True)
    # скрипт полного удаления — рядом с установщиком (такой же кладётся в папку программы)
    shutil.copy2(os.path.join(HELPER, 'payload', 'SaveItLocal-Remove.cmd'), os.path.join(DIST, 'SaveItLocal-Remove.cmd'))
else:
    print('Go не найден — dist/SaveItLocal-Setup.exe не собран')
