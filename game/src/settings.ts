// Player settings: defaults, validation/clamping and localStorage persistence.
// Storage access is always wrapped in try/catch: localStorage can be missing (SSR/tests), throw on
// access (privacy mode, sandboxed iframes) or throw on write (quota exceeded).

import rules from '../../spec/rules.json';

export interface Settings {
  /** Scroll speed in px/ms (SPEC §5; default 0.6). */
  speed: number;
  /**
   * Input offset in ms, subtracted from input timestamps. Positive = the player hits late
   * (e.g. audio/Bluetooth latency), so presses are shifted earlier before judging.
   */
  offsetMs: number;
  /** KeyboardEvent.code per lane, exactly 4 distinct values (e.g. "KeyD"). */
  keys: string[];
  /** Master volume 0..1. */
  volume: number;
}

export const SETTINGS_STORAGE_KEY = 'beatpilot.settings.v1';

export const SETTINGS_LIMITS = {
  speed: { min: 0.2, max: 2.0 },
  offsetMs: { min: -300, max: 300 },
  volume: { min: 0, max: 1 },
} as const;

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  speed: rules.playfield.defaultSpeed,
  offsetMs: 0,
  keys: Object.freeze([...rules.defaultKeys]) as string[],
  volume: 0.8,
});

/** Fresh mutable copy of the defaults. */
export function defaultSettings(): Settings {
  return { ...DEFAULT_SETTINGS, keys: [...DEFAULT_SETTINGS.keys] };
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function num(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? clamp(n, min, max) : fallback;
}

/** A KeyboardEvent.code looks like "KeyD", "Digit1", "Space", "ArrowLeft", "Numpad4"... */
const KEY_CODE_RE = /^[A-Z][A-Za-z0-9]*$/;

/** True if `keys` is a usable lane mapping: one valid, distinct code per lane. */
export function isValidKeyMapping(keys: unknown): keys is string[] {
  return (
    Array.isArray(keys) &&
    keys.length === rules.lanes &&
    keys.every((k) => typeof k === 'string' && KEY_CODE_RE.test(k)) &&
    new Set(keys).size === keys.length
  );
}

/**
 * Coerce arbitrary (possibly corrupt or partial) data into valid Settings.
 * Numbers are clamped to SETTINGS_LIMITS (offset rounded to an integer); invalid or missing fields
 * fall back to defaults. An invalid key mapping is replaced as a whole by the default mapping.
 */
export function sanitizeSettings(input: unknown): Settings {
  const d = defaultSettings();
  if (typeof input !== 'object' || input === null) return d;
  const o = input as Record<string, unknown>;
  const L = SETTINGS_LIMITS;
  return {
    speed: num(o.speed, d.speed, L.speed.min, L.speed.max),
    offsetMs: Math.round(num(o.offsetMs, d.offsetMs, L.offsetMs.min, L.offsetMs.max)),
    keys: isValidKeyMapping(o.keys) ? [...o.keys] : d.keys,
    volume: num(o.volume, d.volume, L.volume.min, L.volume.max),
  };
}

/** Minimal Storage subset so tests (or callers) can inject their own backend. */
export type SettingsStorage = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): SettingsStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null; // e.g. SecurityError when storage is disabled
  }
}

/** Load settings; never throws. Returns defaults when nothing (valid) is stored. */
export function loadSettings(storage: SettingsStorage | null = defaultStorage()): Settings {
  if (!storage) return defaultSettings();
  try {
    const raw = storage.getItem(SETTINGS_STORAGE_KEY);
    return raw == null ? defaultSettings() : sanitizeSettings(JSON.parse(raw));
  } catch {
    return defaultSettings();
  }
}

/**
 * Persist settings (sanitized first); never throws.
 * @returns true if the write succeeded, false if storage is unavailable or the write failed.
 */
export function saveSettings(s: Settings, storage: SettingsStorage | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(sanitizeSettings(s)));
    return true;
  } catch {
    return false;
  }
}
