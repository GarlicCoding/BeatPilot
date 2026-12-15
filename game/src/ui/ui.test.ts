// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChartMeta, ScoreState } from '../core/types';
import {
  createHeader, eligibleOffsetAdjust, formatAccuracy, formatScore, formatSignedMs, keyLabel, levelTier, mountHeader,
  mountResult, mountSettings, mountSongSelect, rebindKey, SETTINGS_LIMITS,
  type ResultData, type SongEntry, type UiSettings,
} from './index';
import { SETTINGS_LIMITS as CORE_LIMITS } from '../settings';
import { _resetI18nForTests, setLocale } from '../i18n';

let root: HTMLElement;
beforeEach(() => {
  _resetI18nForTests();
  setLocale('en', { persist: false });
  root = document.createElement('div');
  document.body.append(root);
});
afterEach(() => {
  root.remove();
  document.body.replaceChildren();
});

const key = (k: string, code = k, target: EventTarget = document.activeElement ?? window, extra = {}) =>
  target.dispatchEvent(new KeyboardEvent('keydown', { key: k, code, bubbles: true, cancelable: true, ...extra }));
const q = <T extends Element = HTMLElement>(sel: string) => root.querySelector<T>(sel)!;

const SONGS: SongEntry[] = [
  { id: 'a', title: 'Alpha', level: 2, bpm: 120, artist: 'BeatPilot Synth' },
  { id: 'b', title: 'Bravo', level: 6, bpm: 140.5 },
  { id: 'c', title: '<img src=x onerror=alert(1)>', level: 10, bpm: 174 },
];

describe('helpers', () => {
  it('formats numbers', () => {
    expect(formatScore(1000000)).toBe('1,000,000');
    expect(formatScore(987)).toBe('987');
    expect(formatAccuracy(98.7654)).toBe('98.77%');
  });
  it('labels key codes', () => {
    expect(keyLabel('KeyD')).toBe('D');
    expect(keyLabel('Digit5')).toBe('5');
    expect(keyLabel('Semicolon')).toBe(';');
    expect(keyLabel('Space')).toBe('Space');
  });
  it('tiers levels', () => {
    expect([1, 4, 8, 10].map(levelTier)).toEqual(['easy', 'normal', 'hard', 'expert']);
  });
  it('rebinds keys with swap on conflict', () => {
    const k = ['KeyD', 'KeyF', 'KeyJ', 'KeyK'];
    expect(rebindKey(k, 0, 'KeyS')).toEqual(['KeyS', 'KeyF', 'KeyJ', 'KeyK']);
    expect(rebindKey(k, 0, 'KeyK')).toEqual(['KeyK', 'KeyF', 'KeyJ', 'KeyD']);
    expect(k).toEqual(['KeyD', 'KeyF', 'KeyJ', 'KeyK']); // not mutated
  });
});

describe('header', () => {
  it('renders tagline and safe GitHub link', () => {
    const un = mountHeader(root, { githubUrl: 'https://github.com/x/y' });
    const a = q<HTMLAnchorElement>('a.bp-github');
    expect(a.href).toBe('https://github.com/x/y');
    expect(a.rel).toContain('noopener');
    expect(a.getAttribute('aria-label')).toMatch(/GitHub/);
    expect(q('.bp-tagline').textContent).toMatch(/rhythm game/);
    un();
    expect(root.children.length).toBe(0);
  });
  it('has an editor link and an EN/KO toggle that switches the locale', () => {
    mountHeader(root);
    expect(q<HTMLAnchorElement>('a.bp-editor-link').getAttribute('href')).toBe('./editor.html');
    expect(q('a.bp-editor-link').textContent).toBe('Chart editor');
    const btns = [...root.querySelectorAll<HTMLButtonElement>('.bp-locale-btn')];
    expect(btns.map((b) => b.textContent)).toEqual(['EN', 'KO']);
    expect(btns[0].getAttribute('aria-pressed')).toBe('true');
    btns[1].click();
    expect(document.documentElement.lang).toBe('ko');
    mountHeader(root);
    expect(q('a.bp-editor-link').textContent).toBe('채보 에디터');
    mountHeader(root, { editorUrl: null, showLocaleToggle: false });
    expect(root.querySelector('a.bp-editor-link')).toBeNull();
    expect(root.querySelector('.bp-locale')).toBeNull();
  });
  it('createHeader uses placeholder by default', () => {
    expect(createHeader().querySelector('a.bp-github')!.getAttribute('href')).toMatch(/github\.com/);
  });
});

describe('mountSongSelect', () => {
  it('renders cards with title/artist/level/bpm and escapes text', () => {
    mountSongSelect(root, SONGS, () => {});
    const cards = root.querySelectorAll('.bp-card');
    expect(cards).toHaveLength(3);
    expect(cards[0].textContent).toContain('Alpha');
    expect(cards[0].textContent).toContain('BeatPilot Synth');
    expect(cards[0].textContent).toContain('120 BPM');
    expect(cards[1].textContent).toContain('140.5 BPM');
    expect(cards[2].querySelector('.bp-level')!.getAttribute('aria-label')).toBe('Level 10');
    expect(cards[2].querySelector('.bp-tier-expert')).not.toBeNull();
    expect(root.querySelector('img')).toBeNull();
    expect(cards[2].querySelector('.bp-card-title')!.textContent).toBe(SONGS[2].title);
  });

  it('buttons call onPick with mode', () => {
    const onPick = vi.fn();
    mountSongSelect(root, SONGS, onPick);
    root.querySelectorAll<HTMLButtonElement>('[data-action="play"]')[1].click();
    root.querySelectorAll<HTMLButtonElement>('[data-action="watch"]')[2].click();
    expect(onPick.mock.calls).toEqual([['b', 'play'], ['c', 'watch']]);
    expect(q('[data-action="watch"]').getAttribute('aria-label')).toBe('Watch AI play Alpha');
  });

  it('keyboard navigation with roving tabindex, Enter plays, W watches', () => {
    const onPick = vi.fn();
    mountSongSelect(root, SONGS, onPick, { selectedId: 'b' });
    const cards = [...root.querySelectorAll<HTMLElement>('.bp-card')];
    expect(document.activeElement).toBe(cards[1]);
    expect(cards.map((c) => c.tabIndex)).toEqual([-1, 0, -1]);
    key('ArrowDown');
    expect(document.activeElement).toBe(cards[2]);
    expect(cards[2].getAttribute('aria-current')).toBe('true');
    key('ArrowDown'); // wraps
    expect(document.activeElement).toBe(cards[0]);
    key('End');
    expect(document.activeElement).toBe(cards[2]);
    key('ArrowUp');
    key('Enter');
    key('w');
    expect(onPick.mock.calls).toEqual([['b', 'play'], ['b', 'watch']]);
  });

  it('Enter on a focused button does not double-fire', () => {
    const onPick = vi.fn();
    mountSongSelect(root, SONGS, onPick);
    const watch = q<HTMLButtonElement>('[data-action="watch"]');
    watch.focus();
    key('Enter', 'Enter', watch);
    expect(onPick).not.toHaveBeenCalled(); // native activation handles it in browsers
  });

  it('shows empty state and includes optional header', () => {
    mountSongSelect(root, [], () => {}, { header: createHeader() });
    expect(q('.bp-empty').textContent).toMatch(/No songs/);
    expect(q('.bp-header')).not.toBeNull();
  });

  it('unmount removes DOM and listeners', () => {
    const onPick = vi.fn();
    const un = mountSongSelect(root, SONGS, onPick);
    const card = root.querySelector('.bp-card')!;
    un();
    un(); // idempotent
    expect(root.children.length).toBe(0);
    key('Enter', 'Enter', card);
    expect(onPick).not.toHaveBeenCalled();
  });
});

const META: ChartMeta = {
  id: 'neon', title: 'Neon <b>Drive</b>', artist: 'BeatPilot Synth', bpm: 128, offsetMs: 0,
  level: 5, lengthMs: 60000, audio: { type: 'synth', seed: 7, style: 'electro' },
};
const score = (o: Partial<ScoreState> = {}): ScoreState => ({
  score: 987654, accuracy: 98.7654, combo: 10, maxCombo: 321,
  counts: { PERFECT: 300, GREAT: 15, GOOD: 6, MISS: 0 }, judged: 321, total: 321, ...o,
});
const RESULT: ResultData = { score: score(), rank: 'S', fullCombo: true, chart: META, player: 'vision' };

describe('mountResult', () => {
  it('renders rank, score, accuracy, counts, max combo, FC badge', () => {
    mountResult(root, RESULT, () => {}, () => {});
    expect(q('.bp-rank').textContent).toBe('S');
    expect(q('.bp-rank').classList.contains('bp-rank-s')).toBe(true);
    expect(q('.bp-rank').getAttribute('aria-label')).toBe('Rank S');
    expect(q('[data-stat="score"]').textContent).toBe('987,654');
    expect(q('[data-stat="accuracy"]').textContent).toBe('98.77%');
    expect(q('[data-stat="max-combo"]').textContent).toBe('321');
    expect(q('[data-judgment="PERFECT"]').textContent).toBe('300');
    expect(q('[data-judgment="MISS"]').textContent).toBe('0');
    expect(q('.bp-fc-badge').textContent).toBe('FULL COMBO');
    expect(q('.bp-result-player').textContent).toContain('Vision AI');
    expect(q('.bp-result-title').textContent).toBe('Neon <b>Drive</b>');
    expect(root.querySelector('b')).toBeNull();
    expect(root.querySelector('[data-action="download"]')).toBeNull();
    expect(document.activeElement).toBe(q('[data-action="retry"]'));
  });

  it('hides FC badge without full combo; unknown player shown as-is', () => {
    mountResult(root, { ...RESULT, fullCombo: false, rank: 'D', player: 'mystery' }, () => {}, () => {});
    expect(root.querySelector('.bp-fc-badge')).toBeNull();
    expect(q('.bp-rank-d')).not.toBeNull();
    expect(q('.bp-result-player').textContent).toContain('mystery');
  });

  it('buttons and keys call callbacks; download optional', () => {
    const retry = vi.fn(), back = vi.fn(), dl = vi.fn();
    const un = mountResult(root, RESULT, retry, back, { onDownloadReplay: dl });
    q<HTMLButtonElement>('[data-action="retry"]').click();
    q<HTMLButtonElement>('[data-action="back"]').click();
    q<HTMLButtonElement>('[data-action="download"]').click();
    key('Escape', 'Escape', window);
    key('r', 'KeyR', window);
    key('r', 'KeyR', window, { repeat: true });
    expect(retry).toHaveBeenCalledTimes(2);
    expect(back).toHaveBeenCalledTimes(2);
    expect(dl).toHaveBeenCalledTimes(1);
    un();
    key('Escape', 'Escape', window);
    expect(back).toHaveBeenCalledTimes(2);
  });
});

const SETTINGS: UiSettings = { speed: 0.6, offsetMs: 0, keys: ['KeyD', 'KeyF', 'KeyJ', 'KeyK'], volume: 0.8 };

describe('result: apply suggested offset', () => {
  it('eligibleOffsetAdjust: human only, >= 20 timed hits, |suggestion| >= 5 ms', () => {
    expect(eligibleOffsetAdjust('human', { count: 20, suggestedOffsetAdjustMs: 12 })).toBe(12);
    expect(eligibleOffsetAdjust('human', { count: 40, suggestedOffsetAdjustMs: -5 })).toBe(-5);
    expect(eligibleOffsetAdjust('human', { count: 19, suggestedOffsetAdjustMs: 12 })).toBeNull();
    expect(eligibleOffsetAdjust('human', { count: 50, suggestedOffsetAdjustMs: 4 })).toBeNull();
    expect(eligibleOffsetAdjust('human', { count: 50, suggestedOffsetAdjustMs: 0 })).toBeNull();
    expect(eligibleOffsetAdjust('human', { count: 50, suggestedOffsetAdjustMs: NaN })).toBeNull();
    for (const p of ['autoplay', 'vision', 'rl', 'ai']) {
      expect(eligibleOffsetAdjust(p, { count: 50, suggestedOffsetAdjustMs: 30 })).toBeNull();
    }
    expect(formatSignedMs(12)).toBe('+12');
    expect(formatSignedMs(-7)).toBe('-7');
    expect(formatSignedMs(0)).toBe('0');
  });

  it('is hidden without a suggestion', () => {
    mountResult(root, RESULT, () => {}, () => {}, { offsetSuggestion: null });
    expect(root.querySelector('[data-action="apply-offset"]')).toBeNull();
    expect(root.querySelector('.bp-offset-toast')).toBeNull();
  });

  it('applies once and shows a confirmation (EN and KO)', () => {
    const onApply = vi.fn(() => 52);
    mountResult(root, { ...RESULT, player: 'human' }, () => {}, () => {}, { offsetSuggestion: { adjustMs: 12, onApply } });
    const btn = q<HTMLButtonElement>('[data-action="apply-offset"]');
    expect(btn.textContent).toBe('Apply suggested offset (+12 ms)');
    expect(btn.getAttribute('aria-label')).toMatch(/\+12 ms/);
    expect(q('.bp-offset-toast').hidden).toBe(true);
    btn.click();
    btn.click();
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(btn.hidden).toBe(true);
    const toast = q('.bp-offset-toast');
    expect(toast.hidden).toBe(false);
    expect(toast.getAttribute('role')).toBe('status');
    expect(toast.textContent).toBe('Input offset set to +52 ms');
    expect(document.activeElement).toBe(q('[data-action="retry"]'));

    setLocale('ko', { persist: false });
    mountResult(root, { ...RESULT, player: 'human' }, () => {}, () => {}, {
      offsetSuggestion: { adjustMs: -8, onApply: () => -8 },
    });
    expect(q('[data-action="apply-offset"]').textContent).toBe('추천 오프셋 적용 (-8 ms)');
    q<HTMLButtonElement>('[data-action="apply-offset"]').click();
    expect(q('.bp-offset-toast').textContent).toBe('입력 오프셋을 -8 ms로 설정했습니다');
  });
});

describe('song cards in Korean', () => {
  it('uses the short "AI 보기" label (fits 360px) with the full aria-label', () => {
    setLocale('ko', { persist: false });
    mountSongSelect(root, SONGS, () => {});
    const watch = q('[data-action="watch"]');
    expect(watch.textContent).toBe('AI 보기');
    expect(watch.getAttribute('aria-label')).toContain('AI가 플레이하는');
  });
});

describe('mountSettings', () => {
  const submit = () => q<HTMLButtonElement>('[data-action="save"]').click();
  const setRange = (name: string, v: string) => {
    const el = q<HTMLInputElement>(`input[name="${name}"]`);
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };

  it('renders labelled sliders with current values', () => {
    mountSettings(root, SETTINGS, () => {});
    const speed = q<HTMLInputElement>('input[name="speed"]');
    expect(root.querySelector(`label[for="${speed.id}"]`)!.textContent).toBe('Scroll speed');
    expect(q('[data-value="speed"]').textContent).toBe('0.60 px/ms');
    expect(q('[data-value="volume"]').textContent).toBe('80%');
    expect(q('[data-value="offsetMs"]').textContent).toBe('0 ms');
    expect([...root.querySelectorAll('.bp-key')].map((b) => b.textContent)).toEqual(['D', 'F', 'J', 'K']);
  });

  it('edits sliders and saves a copy; input not mutated', () => {
    const onSave = vi.fn();
    mountSettings(root, SETTINGS, onSave);
    setRange('speed', '0.9');
    setRange('offsetMs', '-25');
    setRange('volume', '0.5');
    expect(q('[data-value="offsetMs"]').textContent).toBe('-25 ms');
    submit();
    expect(onSave).toHaveBeenCalledWith({ speed: 0.9, offsetMs: -25, volume: 0.5, keys: SETTINGS.keys });
    expect(SETTINGS.speed).toBe(0.6);
  });

  it('clamps out-of-range input and fills missing keys', () => {
    const onSave = vi.fn();
    mountSettings(root, { speed: 9, offsetMs: -999, volume: NaN, keys: ['KeyA'] }, onSave);
    submit();
    // Limits come from SETTINGS_LIMITS (src/settings.ts), the single source of truth.
    expect(onSave).toHaveBeenCalledWith({
      speed: SETTINGS_LIMITS.speed.max,
      offsetMs: SETTINGS_LIMITS.offsetMs.min,
      volume: SETTINGS_LIMITS.volume.min,
      keys: ['KeyA', 'KeyF', 'KeyJ', 'KeyK'],
    });
  });

  it('slider ranges match SETTINGS_LIMITS so the UI never offers a value sanitizeSettings clamps', () => {
    mountSettings(root, SETTINGS, () => {});
    for (const name of ['speed', 'offsetMs', 'volume'] as const) {
      const el = q<HTMLInputElement>(`input[name="${name}"]`);
      expect(Number(el.min)).toBe(SETTINGS_LIMITS[name].min);
      expect(Number(el.max)).toBe(SETTINGS_LIMITS[name].max);
    }
    expect(SETTINGS_LIMITS).toBe(CORE_LIMITS);
  });

  it('captures key bindings, swaps duplicates, Escape cancels', () => {
    const onSave = vi.fn();
    mountSettings(root, SETTINGS, onSave);
    const keys = [...root.querySelectorAll<HTMLButtonElement>('.bp-key')];
    keys[0].click();
    expect(keys[0].classList.contains('is-capturing')).toBe(true);
    expect(keys[0].getAttribute('aria-pressed')).toBe('true');
    key('s', 'KeyS', window);
    expect(keys[0].textContent).toBe('S');
    expect(document.activeElement).toBe(keys[0]);

    keys[1].click();
    key('k', 'KeyK', window); // conflict with lane 3 → swap
    expect(keys.map((b) => b.textContent)).toEqual(['S', 'K', 'J', 'F']);

    keys[2].click();
    key('Tab', 'Tab', window); // reserved: still capturing
    expect(keys[2].classList.contains('is-capturing')).toBe(true);
    submit(); // ignored while capturing
    expect(onSave).not.toHaveBeenCalled();
    key('Escape', 'Escape', window);
    expect(keys[2].textContent).toBe('J');
    expect(q('[aria-live]').textContent).toMatch(/cancelled/);

    submit();
    expect(onSave.mock.calls[0][0].keys).toEqual(['KeyS', 'KeyK', 'KeyJ', 'KeyF']);
  });

  it('reset keys and cancel', () => {
    const onSave = vi.fn(), onCancel = vi.fn();
    const un = mountSettings(root, { ...SETTINGS, keys: ['KeyA', 'KeyS', 'KeyL', 'Semicolon'] }, onSave, { onCancel });
    expect(root.querySelectorAll('.bp-key')[3].textContent).toBe(';');
    q<HTMLButtonElement>('[data-action="reset-keys"]').click();
    submit();
    expect(onSave.mock.calls[0][0].keys).toEqual(['KeyD', 'KeyF', 'KeyJ', 'KeyK']);
    q<HTMLButtonElement>('[data-action="cancel"]').click();
    key('Escape', 'Escape', window);
    expect(onCancel).toHaveBeenCalledTimes(2);
    un();
    key('Escape', 'Escape', window);
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(root.children.length).toBe(0);
  });
});
