// BeatPilot i18n: tiny, dependency-free, fully typed.
//
//   import { t, setLocale, getLocale, onLocaleChange } from '../i18n';
//   t('songSelect.play')                       // "Play" / "플레이"
//   t('songSelect.playAria', { title: 'X' })   // params are type-checked against the template
//
// Locale resolution (first match wins): explicit setLocale() > localStorage override
// (`beatpilot.locale`) > navigator.languages / navigator.language (ko* → 'ko') > 'en'.
// All storage access is wrapped in try/catch (private mode, SSR, sandboxed iframes).
import { en } from './en';
import { ko } from './ko';
import { LOCALES } from './types';
import type { Catalog, Locale, MessageArgs, MessageKey, ParamValue } from './types';

export type { Catalog, Locale, MessageArgs, MessageKey, MessageParamNames, ParamValue } from './types';
export { LOCALES } from './types';
export { en } from './en';
export { ko } from './ko';

export const LOCALE_STORAGE_KEY = 'beatpilot.locale';
export const DEFAULT_LOCALE: Locale = 'en';

export const CATALOGS: { readonly [L in Locale]: Catalog } = { en, ko };

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
interface NavigatorLike {
  language?: string;
  languages?: readonly string[];
}

export function isLocale(v: unknown): v is Locale {
  return typeof v === 'string' && (LOCALES as readonly string[]).includes(v);
}

export function isMessageKey(k: string): k is MessageKey {
  return Object.prototype.hasOwnProperty.call(en, k);
}

/** Map a BCP-47 tag to a supported locale ("ko-KR" → "ko", "en-US" → "en"), or null. */
export function matchLocale(tag: string | null | undefined): Locale | null {
  if (!tag) return null;
  const base = tag.trim().toLowerCase().split(/[-_]/)[0];
  return isLocale(base) ? base : null;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function defaultNavigator(): NavigatorLike | null {
  return typeof navigator !== 'undefined' ? navigator : null;
}

/** Read the saved override, or null. Never throws. */
export function readStoredLocale(storage: StorageLike | null = defaultStorage()): Locale | null {
  try {
    const v = storage?.getItem(LOCALE_STORAGE_KEY);
    return isLocale(v) ? v : null;
  } catch {
    return null;
  }
}

/** Locale from the browser's language preferences (first supported entry), or the default. */
export function detectBrowserLocale(nav: NavigatorLike | null = defaultNavigator()): Locale {
  const tags = [...(nav?.languages ?? []), nav?.language];
  for (const tag of tags) {
    const l = matchLocale(tag);
    if (l) return l;
  }
  return DEFAULT_LOCALE;
}

/** Full resolution: stored override, then browser languages, then 'en'. Pure apart from reads. */
export function detectLocale(
  nav: NavigatorLike | null = defaultNavigator(),
  storage: StorageLike | null = defaultStorage(),
): Locale {
  return readStoredLocale(storage) ?? detectBrowserLocale(nav);
}

// ---------------------------------------------------------------------------- state
let current: Locale | null = null;
const listeners = new Set<(locale: Locale, previous: Locale) => void>();

function applyDocumentLang(locale: Locale): void {
  try {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = locale;
    }
  } catch {
    /* ignore */
  }
}

/** Current locale (lazily detected on first use). */
export function getLocale(): Locale {
  if (current === null) {
    current = detectLocale();
    applyDocumentLang(current);
  }
  return current;
}

export interface SetLocaleOptions {
  /** Save as the user's override in localStorage (default true). */
  persist?: boolean;
}

/**
 * Switch locale. Persists the choice (unless persist:false), updates <html lang> and notifies
 * onLocaleChange listeners — only if the locale actually changed. Invalid values are ignored.
 */
export function setLocale(locale: Locale, opts: SetLocaleOptions = {}): void {
  if (!isLocale(locale)) return;
  const previous = getLocale();
  if (opts.persist !== false) {
    try {
      defaultStorage()?.setItem(LOCALE_STORAGE_KEY, locale);
    } catch {
      /* quota / private mode: keep the in-memory choice */
    }
  }
  if (locale === previous) return;
  current = locale;
  applyDocumentLang(locale);
  for (const cb of [...listeners]) {
    try {
      cb(locale, previous);
    } catch (e) {
      console.error('[i18n] onLocaleChange listener failed', e);
    }
  }
}

/** Forget the saved override and go back to the browser language. */
export function clearLocaleOverride(): void {
  try {
    defaultStorage()?.removeItem(LOCALE_STORAGE_KEY);
  } catch {
    /* ignore */
  }
  setLocale(detectBrowserLocale(), { persist: false });
}

/** Subscribe to locale changes. Returns an unsubscribe function. */
export function onLocaleChange(cb: (locale: Locale, previous: Locale) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** Replace `{name}` placeholders; unknown placeholders are left as-is. */
export function format(template: string, params?: Readonly<Record<string, ParamValue>>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (m, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : m,
  );
}

/**
 * Translate `key` in the current locale. Params are required exactly when the message has
 * placeholders. Falls back to English, then to the key itself (never throws).
 */
export function t<K extends MessageKey>(key: K, ...args: MessageArgs<K>): string {
  return translate(getLocale(), key, ...args);
}

/** Like t() but for an explicit locale (e.g. rendering a language picker or tests). */
export function translate<K extends MessageKey>(
  locale: Locale,
  key: K,
  ...args: MessageArgs<K>
): string {
  const tpl: string | undefined = CATALOGS[locale]?.[key] ?? en[key];
  return format(tpl ?? key, args[0] as Readonly<Record<string, ParamValue>> | undefined);
}

/** Display label for a result/replay player id; unknown ids are shown verbatim. */
export function playerLabel(player: string): string {
  const k = `player.${player}`;
  return isMessageKey(k) ? translate(getLocale(), k as 'player.human') : player;
}

/** Test-only: drop cached locale and listeners so the next getLocale() re-detects. */
export function _resetI18nForTests(): void {
  current = null;
  listeners.clear();
}
