// Словари интерфейса: полнота, подстановки, формы множественного числа, без длинных тире.
// node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LANGS, setLang, t, tn, lang } from '../lib/i18n.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const placeholders = (v) => {
  const s = typeof v === 'object' ? Object.values(v).join(' ') : v;
  return [...new Set(s.match(/\$\d/g) || [])].sort().join(',');
};

test('во всех словарях одни и те же ключи и подстановки', () => {
  const en = LANGS.en;
  for (const [code, dict] of Object.entries(LANGS)) {
    assert.deepEqual(Object.keys(dict).sort(), Object.keys(en).sort(), `ключи ${code}`);
    for (const [key, value] of Object.entries(dict)) {
      assert.equal(typeof value, typeof en[key], `${code}.${key}: тип`);
      assert.equal(placeholders(value), placeholders(en[key]), `${code}.${key}: подстановки`);
      if (typeof value === 'object') assert.ok(value.other, `${code}.${key}: нужна форма other`);
    }
  }
});

test('в текстах интерфейса нет длинных тире', () => {
  const texts = [];
  for (const [code, dict] of Object.entries(LANGS)) {
    for (const [key, value] of Object.entries(dict)) {
      for (const s of typeof value === 'object' ? Object.values(value) : [value]) texts.push([`${code}.${key}`, s]);
    }
  }
  for (const loc of fs.readdirSync(path.join(ROOT, '_locales'))) {
    const msgs = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales', loc, 'messages.json'), 'utf8'));
    for (const [key, { message }] of Object.entries(msgs)) texts.push([`_locales/${loc}.${key}`, message]);
  }
  for (const [where, s] of texts) assert.doesNotMatch(s, /[—–]/, `${where}: «${s}»`);
});

test('все ключи из кода и разметки есть в словаре', () => {
  const files = ['background.js', 'popup.js', 'popup.html', 'offscreen.js', ...fs.readdirSync(path.join(ROOT, 'lib'))
    .filter((f) => f.endsWith('.js')).map((f) => `lib/${f}`)];
  const used = new Set();
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const m of src.matchAll(/\b(?:t|tr|tn)\('([A-Za-z0-9]+)'/g)) used.add(m[1]);
    for (const m of src.matchAll(/data-i18n(?:-title|-aria)?="([A-Za-z0-9]+)"/g)) used.add(m[1]);
  }
  assert.ok(used.size > 100, `найдено ключей: ${used.size}`);
  for (const key of used) assert.ok(key in LANGS.en, `нет ключа ${key}`);
});

test('выбор языка, подстановки и множественное число', () => {
  setLang('ru');
  assert.equal(lang(), 'ru');
  assert.equal(t('startFailed', 'сеть'), 'Не удалось запустить загрузку: сеть');
  assert.deepEqual([1, 2, 5, 11, 21, 22].map((n) => tn('variants', n)),
    ['1 вариант', '2 варианта', '5 вариантов', '11 вариантов', '21 вариант', '22 варианта']);

  setLang('en');
  assert.equal(t('startFailed', 'network'), 'Could not start the download: network');
  assert.deepEqual([1, 2].map((n) => tn('variants', n)), ['1 option', '2 options']);

  // язык без словаря и «как в браузере» в Node (navigator.language) — английский или русский
  assert.equal(setLang('de'), lang());
  assert.ok(['en', 'ru'].includes(setLang('auto')));
  setLang('xx');
  assert.equal(t('noSuchKey'), 'noSuchKey', 'неизвестный ключ виден, а не пустая строка');
  setLang('ru');
});
