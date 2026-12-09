// Локализация интерфейса. Работает одинаково в service worker, попапе, offscreen и Node.
//
// Добавить язык: создать lib/locales/<код>.js (скопировав en.js) и указать его в LANGS.
// Отсутствующие в словаре ключи берутся из английского.
import en from './locales/en.js';
import ru from './locales/ru.js';

export const LANGS = { en, ru };
/** Названия языков на них самих — для списка в настройках. */
export const LANG_NAMES = { en: 'English', ru: 'Русский' };

let pref = 'auto';
let current = '';

/** Язык браузера, если для него есть словарь; иначе английский. */
export function detectLang() {
  const ui = globalThis.chrome?.i18n?.getUILanguage?.() || globalThis.navigator?.language || 'en';
  const base = String(ui).toLowerCase().split(/[-_]/)[0];
  return LANGS[base] ? base : 'en';
}

/** 'auto' — как в браузере; иначе код языка. Возвращает выбранный язык. */
export function setLang(p = 'auto') {
  pref = p || 'auto';
  current = pref !== 'auto' && LANGS[pref] ? pref : detectLang();
  return current;
}

export function lang() {
  return current || setLang(pref);
}

const fill = (s, args) => s.replace(/\$(\d)/g, (m, i) => (args[i - 1] ?? '') + '');

/** Текст по ключу с подстановкой $1, $2… */
export function t(key, ...args) {
  const v = LANGS[lang()][key] ?? LANGS.en[key];
  if (v == null) return key;
  if (typeof v === 'object') return tn(key, args[0], ...args.slice(1));
  return fill(v, args);
}

const pluralRules = {};

/** Форма множественного числа для n: ключ со значением { one, few, many, other }. */
export function tn(key, n, ...rest) {
  const code = lang();
  const v = LANGS[code][key] ?? LANGS.en[key];
  if (v == null) return key;
  if (typeof v === 'string') return fill(v, [n, ...rest]);
  const rules = pluralRules[code] || (pluralRules[code] = new Intl.PluralRules(code));
  const form = v[rules.select(Number(n) || 0)] ?? v.other;
  return fill(form, [n, ...rest]);
}
