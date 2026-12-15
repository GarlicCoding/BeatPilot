// Settings screen: scroll speed, audio offset, volume and per-lane key binding capture.
//
// The settings shape mirrors `Settings` from src/settings.ts (G5); it is redeclared
// structurally here. Slider ranges come from SETTINGS_LIMITS in src/settings.ts (single source of
// truth) so the UI can never offer or save a value that sanitizeSettings would clamp.
import { DEFAULT_SETTINGS, SETTINGS_LIMITS } from '../settings';
import { t } from '../i18n';
import { Disposer, h, keyLabel, mountInto } from './dom';

export { SETTINGS_LIMITS };

export interface UiSettings {
  speed: number;     // px/ms
  offsetMs: number;  // audio/visual offset
  keys: string[];    // KeyboardEvent.code per lane
  volume: number;    // 0..1
}

export interface SettingsOptions {
  /** Called when the user cancels (button or Escape while not capturing). */
  onCancel?: () => void;
}

/** Slider step per setting; min/max come from SETTINGS_LIMITS (values outside are clamped on mount). */
export const SLIDER_STEPS = {
  speed: 0.05,
  offsetMs: 1,
  volume: 0.05,
} as const;

/** Default lane keys (from spec/rules.json via DEFAULT_SETTINGS). */
const DEFAULT_KEYS: readonly string[] = DEFAULT_SETTINGS.keys;

/** Codes that cannot be bound (used for navigation/cancel). */
const RESERVED = new Set(['Escape', 'Tab', 'Enter']);

function clamp(v: number, min: number, max: number): number {
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min;
}

/**
 * Assign `code` to `lane`. If another lane already uses that code the two lanes
 * swap, so bindings always stay unique.
 */
export function rebindKey(keys: readonly string[], lane: number, code: string): string[] {
  const next = keys.slice();
  const other = next.indexOf(code);
  if (other !== -1 && other !== lane) next[other] = next[lane];
  next[lane] = code;
  return next;
}

export function mountSettings(
  root: HTMLElement,
  settings: UiSettings,
  onSave: (s: UiSettings) => void,
  opts: SettingsOptions = {},
): () => void {
  const d = new Disposer();
  const L = SETTINGS_LIMITS;
  const draft: UiSettings = {
    speed: clamp(settings.speed, L.speed.min, L.speed.max),
    offsetMs: Math.round(clamp(settings.offsetMs, L.offsetMs.min, L.offsetMs.max)),
    volume: clamp(settings.volume, L.volume.min, L.volume.max),
    keys: DEFAULT_KEYS.map((k, i) => settings.keys?.[i] ?? k),
  };
  /** Lane currently waiting for a key press, or null. */
  let capturing: number | null = null;

  // ---- sliders -----------------------------------------------------------
  function slider(
    key: 'speed' | 'offsetMs' | 'volume',
    label: string,
    fmt: (v: number) => string,
    hint: string,
  ): HTMLElement {
    const id = `bp-set-${key}`;
    const lim = L[key];
    const out = h('output', { class: 'bp-set-value', for: id, 'data-value': key }, fmt(draft[key]));
    const input = h('input', {
      type: 'range', id, name: key,
      min: lim.min, max: lim.max, step: SLIDER_STEPS[key], value: draft[key],
      'aria-describedby': `${id}-hint`,
    });
    const sync = () => {
      draft[key] = clamp(Number(input.value), lim.min, lim.max);
      out.textContent = fmt(draft[key]);
      input.setAttribute('aria-valuetext', fmt(draft[key]));
    };
    input.setAttribute('aria-valuetext', fmt(draft[key]));
    d.listen(input, 'input', sync);
    d.listen(input, 'change', sync);
    return h(
      'div',
      { class: 'bp-set-row' },
      h('label', { for: id }, label),
      input,
      out,
      h('p', { class: 'bp-set-hint', id: `${id}-hint` }, hint),
    );
  }

  // ---- key bindings ------------------------------------------------------
  const live = h('p', { class: 'bp-sr-only', 'aria-live': 'polite' });
  const keyButtons = draft.keys.map((_, lane) => {
    const b = h('button', { type: 'button', class: 'bp-key', 'data-lane': lane });
    d.listen(b, 'click', () => startCapture(lane));
    return b;
  });

  function renderKeys(): void {
    keyButtons.forEach((b, lane) => {
      const waiting = capturing === lane;
      b.textContent = waiting ? '…' : keyLabel(draft.keys[lane]);
      b.classList.toggle('is-capturing', waiting);
      b.setAttribute('aria-pressed', String(waiting));
      b.setAttribute(
        'aria-label',
        waiting
          ? t('settings.laneCaptureAria', { lane: lane + 1 })
          : t('settings.laneKeyAria', { lane: lane + 1, key: keyLabel(draft.keys[lane]) }),
      );
    });
  }

  function startCapture(lane: number): void {
    capturing = lane;
    live.textContent = t('settings.captureStart', { lane: lane + 1 });
    renderKeys();
  }

  function stopCapture(msg: string): void {
    const lane = capturing;
    capturing = null;
    live.textContent = msg;
    renderKeys();
    if (lane !== null) keyButtons[lane].focus();
  }

  // Capture phase so the key never reaches other handlers (e.g. button activation).
  d.listen<KeyboardEvent>(
    window,
    'keydown',
    (e) => {
      if (capturing !== null) {
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        if (e.code === 'Escape') {
          stopCapture(t('settings.captureCancelled'));
        } else if (e.code && !RESERVED.has(e.code)) {
          const lane = capturing;
          draft.keys = rebindKey(draft.keys, lane, e.code);
          stopCapture(t('settings.captureBound', { lane: lane + 1, key: keyLabel(e.code) }));
        }
        return;
      }
      if (e.key === 'Escape' && opts.onCancel) {
        e.preventDefault();
        opts.onCancel();
      }
    },
    { capture: true },
  );

  // ---- form --------------------------------------------------------------
  const form = h(
    'form',
    { class: 'bp-settings-form', 'aria-labelledby': 'bp-settings-h', novalidate: true },
    slider('speed', t('settings.speed'), (v) => t('settings.speedValue', { value: v.toFixed(2) }),
      t('settings.speedHint')),
    slider('offsetMs', t('settings.offset'),
      (v) => t('settings.offsetValue', { value: `${v > 0 ? '+' : ''}${Math.round(v)}` }),
      t('settings.offsetHint')),
    slider('volume', t('settings.volume'), (v) => t('settings.volumeValue', { value: Math.round(v * 100) }),
      t('settings.volumeHint')),
    h(
      'fieldset',
      { class: 'bp-set-keys' },
      h('legend', {}, t('settings.keys')),
      h('div', { class: 'bp-key-row' }, ...keyButtons),
      h('p', { class: 'bp-set-hint' }, t('settings.keysHint')),
      live,
    ),
    h(
      'div',
      { class: 'bp-actions' },
      h('button', { type: 'submit', class: 'bp-btn bp-btn-primary', 'data-action': 'save' }, t('settings.save')),
      opts.onCancel
        ? h('button', { type: 'button', class: 'bp-btn bp-btn-ghost', 'data-action': 'cancel' }, t('settings.cancel'))
        : null,
      h('button', { type: 'button', class: 'bp-btn bp-btn-ghost', 'data-action': 'reset-keys' }, t('settings.resetKeys')),
    ),
  );

  d.listen(form, 'submit', (e) => {
    e.preventDefault();
    if (capturing !== null) return;
    onSave({ ...draft, keys: draft.keys.slice() });
  });
  d.listen(form, 'click', (e) => {
    const action = (e.target as HTMLElement).closest('[data-action]')?.getAttribute('data-action');
    if (action === 'cancel') opts.onCancel?.();
    else if (action === 'reset-keys') {
      capturing = null;
      draft.keys = DEFAULT_KEYS.slice();
      live.textContent = t('settings.keysReset', { keys: DEFAULT_KEYS.map(keyLabel).join(' ') });
      renderKeys();
    }
  });

  renderKeys();
  const screen = h(
    'section',
    { class: 'bp-screen bp-settings', 'aria-labelledby': 'bp-settings-h' },
    h('h2', { class: 'bp-screen-title', id: 'bp-settings-h' }, t('settings.title')),
    form,
  );
  return mountInto(root, screen, d);
}
