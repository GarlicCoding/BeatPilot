// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CATALOGS, LOCALE_STORAGE_KEY, LOCALES, _resetI18nForTests, clearLocaleOverride, detectBrowserLocale,
  detectLocale, en, format, getLocale, isLocale, isMessageKey, ko, matchLocale, onLocaleChange,
  playerLabel, readStoredLocale, setLocale, t, translate,
} from './index';
import type { MessageKey } from './index';

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

function mockLanguages(languages: string[]) {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(languages);
  vi.spyOn(navigator, 'language', 'get').mockReturnValue(languages[0] ?? '');
}

beforeEach(() => {
  localStorage.clear();
  _resetI18nForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  _resetI18nForTests();
});

describe('catalogs', () => {
  it('every locale has exactly the English keys', () => {
    const keys = Object.keys(en).sort();
    for (const l of LOCALES) expect(Object.keys(CATALOGS[l]).sort()).toEqual(keys);
  });

  it('placeholders match English for every key and locale', () => {
    for (const l of LOCALES) {
      for (const k of Object.keys(en) as MessageKey[]) {
        expect([l, k, placeholders(CATALOGS[l][k])]).toEqual([l, k, placeholders(en[k])]);
      }
    }
  });

  it('no empty strings; Korean sentences are actually translated', () => {
    for (const l of LOCALES) for (const v of Object.values(CATALOGS[l])) expect(v.trim()).not.toBe('');
    for (const k of ['songSelect.title', 'settings.title', 'pause.resume', 'error.title'] as const) {
      expect(ko[k]).not.toBe(en[k]);
      expect(ko[k]).toMatch(/[가-힣]/);
    }
  });

  it('language endonyms are identical in all catalogs', () => {
    for (const l of LOCALES) {
      expect(CATALOGS[l]['locale.en']).toBe('English');
      expect(CATALOGS[l]['locale.ko']).toBe('한국어');
    }
  });
});

describe('format / t', () => {
  it('substitutes params and leaves unknown placeholders', () => {
    expect(format('a {x} b {y}', { x: 1 })).toBe('a 1 b {y}');
    expect(format('no params')).toBe('no params');
  });

  it('translates in the current locale with params', () => {
    setLocale('en', { persist: false });
    expect(t('songSelect.play')).toBe('Play');
    expect(t('songSelect.playAria', { title: 'Neon' })).toBe('Play Neon');
    setLocale('ko', { persist: false });
    expect(t('songSelect.play')).toBe('플레이');
    expect(t('settings.captureBound', { lane: 2, key: 'F' })).toBe('2번 레인을 F 키로 지정했습니다.');
    expect(translate('en', 'error.chartLoad', { title: 'X', message: 'boom' })).toBe(
      'Could not load "X": boom',
    );
  });

  it('type-checks keys and params', () => {
    // These lines only need to compile-fail; they are never executed.
    const typeOnly = () => {
      // @ts-expect-error unknown key
      t('does.not.exist');
      // @ts-expect-error missing required params
      t('songSelect.playAria');
      // @ts-expect-error wrong param name
      t('songSelect.playAria', { name: 'x' });
      // @ts-expect-error params not allowed
      t('songSelect.play', { title: 'x' });
    };
    expect(typeof typeOnly).toBe('function');
  });

  it('playerLabel maps known ids and passes through unknown ones', () => {
    setLocale('ko', { persist: false });
    expect(playerLabel('autoplay')).toBe('오토플레이 봇');
    expect(playerLabel('my-bot')).toBe('my-bot');
    setLocale('en', { persist: false });
    expect(playerLabel('human')).toBe('You');
    expect(isMessageKey('player.rl')).toBe(true);
    expect(isMessageKey('nope')).toBe(false);
  });
});

describe('locale detection', () => {
  it('matchLocale handles region tags and junk', () => {
    expect(matchLocale('ko-KR')).toBe('ko');
    expect(matchLocale('en_GB')).toBe('en');
    expect(matchLocale('fr-FR')).toBeNull();
    expect(matchLocale('')).toBeNull();
    expect(isLocale('ko')).toBe(true);
    expect(isLocale('kr')).toBe(false);
  });

  it('uses the first supported browser language', () => {
    expect(detectBrowserLocale({ languages: ['fr-FR', 'ko-KR', 'en'] })).toBe('ko');
    expect(detectBrowserLocale({ language: 'ja-JP' })).toBe('en');
    expect(detectBrowserLocale(null)).toBe('en');
  });

  it('stored override wins over browser language; invalid stored values ignored', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    expect(detectLocale({ language: 'ko-KR' }, storage)).toBe('ko');
    store.set(LOCALE_STORAGE_KEY, 'en');
    expect(detectLocale({ language: 'ko-KR' }, storage)).toBe('en');
    store.set(LOCALE_STORAGE_KEY, 'xx');
    expect(readStoredLocale(storage)).toBeNull();
  });

  it('survives a throwing localStorage', () => {
    const boom = () => {
      throw new Error('SecurityError');
    };
    const storage = { getItem: boom, setItem: boom, removeItem: boom };
    expect(readStoredLocale(storage)).toBeNull();
    expect(detectLocale({ language: 'ko' }, storage)).toBe('ko');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(boom);
    expect(() => setLocale('ko')).not.toThrow();
    expect(getLocale()).toBe('ko');
  });

  it('getLocale auto-detects from navigator and sets <html lang>', () => {
    mockLanguages(['ko-KR', 'en-US']);
    expect(getLocale()).toBe('ko');
    expect(document.documentElement.lang).toBe('ko');
  });

  it('setLocale persists the override, clearLocaleOverride removes it', () => {
    mockLanguages(['ko-KR']);
    setLocale('en');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en');
    _resetI18nForTests();
    expect(getLocale()).toBe('en'); // override beats navigator
    clearLocaleOverride();
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull();
    expect(getLocale()).toBe('ko');
  });

  it('persist:false does not write storage; invalid locales are ignored', () => {
    setLocale('ko', { persist: false });
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull();
    setLocale('xx' as never);
    expect(getLocale()).toBe('ko');
  });
});

describe('onLocaleChange', () => {
  it('fires only on actual changes, with previous locale, and unsubscribes', () => {
    setLocale('en', { persist: false });
    const cb = vi.fn();
    const off = onLocaleChange(cb);
    setLocale('en', { persist: false });
    expect(cb).not.toHaveBeenCalled();
    setLocale('ko', { persist: false });
    expect(cb).toHaveBeenCalledWith('ko', 'en');
    off();
    setLocale('en', { persist: false });
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('a throwing listener does not block others', () => {
    setLocale('en', { persist: false });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const good = vi.fn();
    onLocaleChange(() => {
      throw new Error('bad');
    });
    onLocaleChange(good);
    setLocale('ko', { persist: false });
    expect(good).toHaveBeenCalledOnce();
  });
});
