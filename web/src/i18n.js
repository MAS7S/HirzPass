import english from './locales/en.json';
import arabic from './locales/ar.json';
import { settingName } from './accounts.js';

const messages = { en: english, ar: arabic };
let current = 'en';

export function language() {
  return current;
}

export function setLanguage(locale) {
  if (!Object.hasOwn(messages, locale)) return;
  current = locale;
  try {
    localStorage.setItem(settingName('language'), current);
  } catch {
    // The selection still works for the current session.
  }
}

export function loadLanguage() {
  try {
    const saved = localStorage.getItem(settingName('language'));
    if (Object.hasOwn(messages, saved)) current = saved;
  } catch {
    // English remains available even when preference storage is blocked.
  }
}

export function t(key, values = {}) {
  const message = messages[current][key] ?? english[key] ?? key;
  return message.replace(/\{([A-Za-z]+)\}/g, (match, name) =>
    Object.hasOwn(values, name) ? String(values[name]) : match);
}

export function number(value) {
  return new Intl.NumberFormat(current).format(value);
}

export function accountCount(count) {
  const category = new Intl.PluralRules(current).select(count);
  return t(`account.count.${category}`, { count: number(count) });
}

export function applyLanguage() {
  document.documentElement.lang = current;
  document.documentElement.dir = current === 'ar' ? 'rtl' : 'ltr';
  for (const element of document.querySelectorAll('[data-i18n]')) {
    const { i18n, i18nCount } = element.dataset;
    element.textContent = t(i18n, i18nCount === undefined ? undefined : { count: number(Number(i18nCount)) });
  }
  for (const [selector, attribute, key] of [
    ['[data-i18n-label]', 'aria-label', 'i18nLabel'],
    ['[data-i18n-description]', 'aria-description', 'i18nDescription'],
    ['[data-i18n-placeholder]', 'placeholder', 'i18nPlaceholder'],
    ['[data-i18n-content]', 'content', 'i18nContent'],
    ['[data-i18n-title]', 'title', 'i18nTitle'],
  ]) {
    for (const element of document.querySelectorAll(selector)) {
      element.setAttribute(attribute, t(element.dataset[key]));
    }
  }
}
