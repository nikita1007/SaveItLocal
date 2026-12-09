#!/usr/bin/env python3
"""Поддельные explorer.exe / powershell.exe для тестов хоста: пишет аргументы в
FAKE_WIN_LOG и печатает FAKE_WIN_OUT (как будто пользователь выбрал эту папку)."""
import json
import os
import sys

with open(os.environ['FAKE_WIN_LOG'], 'w', encoding='utf-8') as f:
    json.dump({'args': sys.argv[1:], 'initial': os.environ.get('SIL_INITIAL', ''),
               'wslenv': os.environ.get('WSLENV', '')}, f, ensure_ascii=False)
sys.stdout.write(os.environ.get('FAKE_WIN_OUT', ''))
sys.exit(1)  # explorer.exe возвращает 1 и при успехе
