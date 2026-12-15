import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
  defaultSettings,
  isValidKeyMapping,
  loadSettings,
  sanitizeSettings,
  saveSettings,
  type SettingsStorage,
} from './settings';

function memStorage(init: Record<string, string> = {}): SettingsStorage & { data: Record<string, string> } {
  const data = { ...init };
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = v;
    },
  };
}

describe('settings', () => {
  it('defaults mirror rules.json', () => {
    expect(DEFAULT_SETTINGS).toEqual({ speed: 0.6, offsetMs: 0, keys: ['KeyD', 'KeyF', 'KeyJ', 'KeyK'], volume: 0.8 });
    const a = defaultSettings();
    a.keys[0] = 'KeyA';
    expect(DEFAULT_SETTINGS.keys[0]).toBe('KeyD'); // copies are independent
  });

  it('clamps and rounds numeric fields', () => {
    const s = sanitizeSettings({ speed: 99, offsetMs: -1000.4, volume: -2, keys: ['KeyA', 'KeyS', 'KeyL', 'Semicolon'] });
    expect(s).toEqual({ speed: 2, offsetMs: -300, volume: 0, keys: ['KeyA', 'KeyS', 'KeyL', 'Semicolon'] });
    expect(sanitizeSettings({ offsetMs: 12.6 }).offsetMs).toBe(13);
    expect(sanitizeSettings({ speed: '0.9' }).speed).toBe(0.9);
  });

  it('falls back to defaults for invalid data', () => {
    expect(sanitizeSettings(null)).toEqual(defaultSettings());
    expect(sanitizeSettings('x')).toEqual(defaultSettings());
    const s = sanitizeSettings({ speed: NaN, offsetMs: 'abc', volume: Infinity, keys: ['KeyD', 'KeyD', 'KeyJ', 'KeyK'] });
    expect(s).toEqual(defaultSettings());
  });

  it('validates key mappings', () => {
    expect(isValidKeyMapping(['KeyD', 'KeyF', 'KeyJ', 'KeyK'])).toBe(true);
    expect(isValidKeyMapping(['KeyD', 'KeyF', 'KeyJ'])).toBe(false);
    expect(isValidKeyMapping(['d', 'f', 'j', 'k'])).toBe(false); // key, not code
    expect(isValidKeyMapping(['KeyD', 'KeyF', 'KeyJ', 3])).toBe(false);
    expect(isValidKeyMapping('KeyD')).toBe(false);
  });

  it('round-trips through storage', () => {
    const st = memStorage();
    const s = { speed: 1.1, offsetMs: 25, keys: ['KeyS', 'KeyD', 'KeyK', 'KeyL'], volume: 0.5 };
    expect(saveSettings(s, st)).toBe(true);
    expect(JSON.parse(st.data[SETTINGS_STORAGE_KEY])).toEqual(s);
    expect(loadSettings(st)).toEqual(s);
  });

  it('sanitizes on save and load', () => {
    const st = memStorage();
    saveSettings({ speed: 10, offsetMs: 0, keys: [], volume: 1 }, st);
    expect(JSON.parse(st.data[SETTINGS_STORAGE_KEY]).speed).toBe(2);
    st.data[SETTINGS_STORAGE_KEY] = JSON.stringify({ volume: 5 });
    expect(loadSettings(st)).toEqual({ ...defaultSettings(), volume: 1 });
  });

  it('never throws on broken storage', () => {
    const throwing: SettingsStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceeded');
      },
    };
    expect(loadSettings(throwing)).toEqual(defaultSettings());
    expect(saveSettings(defaultSettings(), throwing)).toBe(false);
    expect(loadSettings(memStorage({ [SETTINGS_STORAGE_KEY]: '{not json' }))).toEqual(defaultSettings());
    expect(loadSettings(null)).toEqual(defaultSettings());
    expect(saveSettings(defaultSettings(), null)).toBe(false);
  });

  it('uses window.localStorage by default', () => {
    localStorage.removeItem(SETTINGS_STORAGE_KEY);
    expect(loadSettings()).toEqual(defaultSettings());
    expect(saveSettings({ ...defaultSettings(), offsetMs: -40 })).toBe(true);
    expect(loadSettings().offsetMs).toBe(-40);
    localStorage.removeItem(SETTINGS_STORAGE_KEY);
  });
});
