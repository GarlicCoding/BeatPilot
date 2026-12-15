import { describe, expect, it, vi } from 'vitest';
import type { JudgmentEvent, NoteState, ScoreState, Note, Lane } from '../core/types';
import { PlayfieldRenderer, buildNoteDrawList, clipRectY, notesEndMs, pressedHighlights,
  type RenderFrame } from './playfield';
import { HIGHLIGHT_COLORS, HOLD_COLORS } from './geometry';
import { activeFlashes, latestPopup, timingHint, effectProgress } from './effects';
import { clamp01, ellipsize, formatAccuracy, formatScore } from './hud';

// ------------------------------------------------------------------ fixtures

function ns(note: Note, index: number, extra: Partial<NoteState> = {}): NoteState {
  return { note, index, head: null, tail: null, holding: false, headDelta: null, ...extra };
}
const tap = (t: number, lane: Lane, i = 0, extra: Partial<NoteState> = {}) =>
  ns({ t, lane, type: 'tap' }, i, extra);
const hold = (t: number, lane: Lane, dur: number, i = 0, extra: Partial<NoteState> = {}) =>
  ns({ t, lane, type: 'hold', dur }, i, extra);

const score: ScoreState = {
  score: 123456, accuracy: 41.4, combo: 42, maxCombo: 50,
  counts: { PERFECT: 40, GREAT: 2, GOOD: 0, MISS: 1 }, judged: 43, total: 100,
};

function ev(time: number, lane: Lane, judgment: JudgmentEvent['judgment'], delta: number | null = 0):
  JudgmentEvent {
  return { time, noteIndex: 0, lane, part: 'head', judgment, delta };
}

/** Recording mock of CanvasRenderingContext2D: logs fillRect calls with the active fillStyle. */
function mockCtx() {
  const rects: { x: number; y: number; w: number; h: number; style: unknown; clipped: boolean }[] = [];
  const texts: string[] = [];
  let depth = 0;
  let clipDepth = Infinity;
  const grad = { addColorStop: vi.fn() };
  const ctx: Record<string, unknown> = {
    fillStyle: '#000', globalAlpha: 1, shadowBlur: 0, shadowColor: '', font: '',
    textAlign: 'left', textBaseline: 'alphabetic', imageSmoothingEnabled: true,
    setTransform: vi.fn(), save: vi.fn(() => { depth++; }),
    restore: vi.fn(() => { depth--; if (depth < clipDepth) clipDepth = Infinity; }),
    clip: vi.fn(() => { clipDepth = Math.min(clipDepth, depth); }),
    beginPath: vi.fn(), rect: vi.fn(), moveTo: vi.fn(), arcTo: vi.fn(), closePath: vi.fn(),
    fill: vi.fn(), translate: vi.fn(), rotate: vi.fn(), scale: vi.fn(),
    createLinearGradient: vi.fn(() => grad),
    fillText: vi.fn((t: string) => { texts.push(t); }),
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
      rects.push({ x, y, w, h, style: ctx.fillStyle, clipped: depth >= clipDepth });
    }),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, raw: ctx, rects, texts };
}

function frame(over: Partial<RenderFrame> = {}): RenderFrame {
  return {
    now: 1000, speed: 0.6, notes: [], pressed: [false, false, false, false], effects: [],
    score, title: 'Neon Drive', ...over,
  };
}

// ------------------------------------------------------------------ pure helpers

describe('buildNoteDrawList', () => {
  it('draws unjudged taps and skips judged ones', () => {
    const list = buildNoteDrawList([tap(1000, 0, 0), tap(1000, 1, 1, { head: 'PERFECT' })], 1000, 0.6);
    expect(list.heads).toHaveLength(1);
    expect(list.heads[0]).toEqual({ rect: { x: 84, y: 594, w: 72, h: 18 }, color: '#4cc9f0' });
    expect(list.bodies).toHaveLength(0);
  });

  it('culls notes above the canvas and stops iterating past the look-ahead', () => {
    const base = tap(5000, 2, 2);
    let touched = 0;
    const far = { ...base, get note() { touched++; return base.note; } } as NoteState;
    const list = buildNoteDrawList([tap(2100, 0, 0), tap(2200, 1, 1), far], 0, 0.6);
    // 2100ms ahead → bottom at 612-1260 < 0 → off-screen
    expect(list.heads).toHaveLength(0);
    expect(touched).toBe(0); // loop broke before touching the third note
  });

  it('clips notes only to the canvas (heads below the judge line are still drawn)', () => {
    const list = buildNoteDrawList([tap(900, 3, 0)], 1000, 0.6); // 100ms late → yb = 672
    expect(list.heads[0].rect).toEqual({ x: 324, y: 654, w: 72, h: 18 });
    const partial = buildNoteDrawList([tap(2000, 0, 0)], 1000, 0.6); // yb = 12
    expect(partial.heads[0].rect).toEqual({ x: 84, y: 0, w: 72, h: 12 });
  });

  it('draws an unjudged hold as body + head', () => {
    const list = buildNoteDrawList([hold(1500, 1, 500, 0)], 1000, 0.6);
    expect(list.bodies).toEqual([{ rect: { x: 176, y: 12, w: 48, h: 300 }, color: HOLD_COLORS[1] }]);
    expect(list.heads[0].rect).toEqual({ x: 164, y: 294, w: 72, h: 18 });
  });

  it('draws an active hold as body only, pinned to [yb_tail, 612)', () => {
    const list = buildNoteDrawList(
      [hold(800, 2, 500, 0, { head: 'GREAT', holding: true })], 1000, 0.6);
    expect(list.heads).toHaveLength(0);
    expect(list.bodies[0].rect).toEqual({ x: 256, y: 432, w: 48, h: 180 });
  });

  it('skips missed, finished and broken holds', () => {
    const list = buildNoteDrawList([
      hold(1000, 0, 500, 0, { head: 'MISS', tail: 'MISS' }),
      hold(1000, 1, 500, 1, { head: 'PERFECT', tail: 'PERFECT' }),
      hold(1000, 2, 500, 2, { head: 'PERFECT', tail: 'MISS' }),
      hold(1000, 3, 500, 3, { head: 'PERFECT', holding: false }),
    ], 1100, 0.6);
    expect(list.bodies).toHaveLength(0);
    expect(list.heads).toHaveLength(0);
  });

  it('clipRectY intersects or returns null', () => {
    expect(clipRectY({ x: 0, y: -5, w: 10, h: 10 }, 0, 720)).toEqual({ x: 0, y: 0, w: 10, h: 5 });
    expect(clipRectY({ x: 0, y: 720, w: 10, h: 10 }, 0, 720)).toBeNull();
  });

  it('notesEndMs includes hold durations', () => {
    expect(notesEndMs([tap(100, 0), hold(200, 1, 900)])).toBe(1100);
    expect(notesEndMs([])).toBe(0);
  });

  it('pressedHighlights returns SPEC rects for pressed lanes only', () => {
    expect(pressedHighlights([false, true, false, true])).toEqual([
      { rect: { x: 161, y: 640, w: 78, h: 80 }, color: HIGHLIGHT_COLORS[1] },
      { rect: { x: 321, y: 640, w: 78, h: 80 }, color: HIGHLIGHT_COLORS[3] },
    ]);
  });
});

describe('effects helpers', () => {
  it('effectProgress is -1 outside the lifetime', () => {
    expect(effectProgress(100, 100, 200)).toBe(0);
    expect(effectProgress(200, 100, 200)).toBe(0.5);
    expect(effectProgress(300, 100, 200)).toBe(-1);
    expect(effectProgress(50, 100, 200)).toBe(-1);
  });
  it('activeFlashes keeps the latest non-MISS hit per lane', () => {
    const effects = [ev(0, 0, 'PERFECT'), ev(900, 1, 'GREAT'), ev(950, 1, 'GOOD'), ev(960, 2, 'MISS')];
    const f = activeFlashes(effects, 1000, 180);
    expect(f[0]).toBeNull();
    expect(f[1]?.judgment).toBe('GOOD');
    expect(f[2]).toBeNull();
  });
  it('latestPopup returns the newest live event', () => {
    expect(latestPopup([ev(500, 0, 'GREAT'), ev(800, 1, 'MISS')], 1000)?.judgment).toBe('MISS');
    expect(latestPopup([ev(0, 0, 'GREAT')], 1000)).toBeNull();
    expect(latestPopup([], 1000)).toBeNull();
  });
  it('timingHint labels early/late for imperfect timed hits', () => {
    expect(timingHint(ev(0, 0, 'GREAT', -50))).toBe('EARLY');
    expect(timingHint(ev(0, 0, 'GOOD', 90))).toBe('LATE');
    expect(timingHint(ev(0, 0, 'PERFECT', 10))).toBe('');
    expect(timingHint(ev(0, 0, 'MISS', null))).toBe('');
  });
});

describe('hud helpers', () => {
  it('formats score and accuracy', () => {
    expect(formatScore(123456)).toBe('0123456');
    expect(formatScore(1_000_000)).toBe('1000000');
    expect(formatAccuracy(98.765)).toBe('98.77%');
    expect(formatAccuracy(NaN)).toBe('0.00%');
  });
  it('clamps and ellipsizes', () => {
    expect(clamp01(1.5)).toBe(1);
    expect(clamp01(-1)).toBe(0);
    expect(clamp01(NaN)).toBe(0);
    expect(ellipsize('abcdef', 4)).toBe('abc…');
    expect(ellipsize('abc', 4)).toBe('abc');
  });
});

// ------------------------------------------------------------------ renderer

describe('PlayfieldRenderer', () => {
  it('sizes the backing store for HiDPI and scales the transform', () => {
    const canvas = document.createElement('canvas');
    const { ctx, raw } = mockCtx();
    const r = new PlayfieldRenderer(canvas, { context: ctx, dpr: 2 });
    expect(canvas.width).toBe(960);
    expect(canvas.height).toBe(1440);
    expect(canvas.style.width).toBe('480px');
    r.draw(frame());
    expect(raw.setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
    expect(raw.imageSmoothingEnabled).toBe(false);
    expect(r.pixelRatio).toBe(2);
  });

  it('throws when no 2D context is available', () => {
    const canvas = { getContext: () => null, style: {} } as unknown as HTMLCanvasElement;
    expect(() => new PlayfieldRenderer(canvas, { dpr: 1 })).toThrow(/context/);
  });

  it('draws layers in SPEC §5.1 order with exact rects', () => {
    const canvas = document.createElement('canvas');
    const { ctx, rects } = mockCtx();
    const r = new PlayfieldRenderer(canvas, { context: ctx, dpr: 1, hud: false, effects: false });
    r.draw(frame({
      notes: [hold(1500, 1, 500, 0), tap(1000, 0, 1)],
      pressed: [true, false, false, false],
    }));
    expect(rects.map((x) => [x.x, x.y, x.w, x.h, x.style])).toEqual([
      [0, 0, 480, 720, '#0b0f1a'],
      [79, 0, 2, 720, '#1f2a44'], [159, 0, 2, 720, '#1f2a44'], [239, 0, 2, 720, '#1f2a44'],
      [319, 0, 2, 720, '#1f2a44'], [399, 0, 2, 720, '#1f2a44'],
      [81, 640, 78, 80, HIGHLIGHT_COLORS[0]],
      [176, 12, 48, 300, HOLD_COLORS[1]],
      [164, 294, 72, 18, '#f1faee'],
      [84, 594, 72, 18, '#4cc9f0'],
      [80, 610, 320, 4, '#ff4d6d'],
    ]);
  });

  it('keeps effects and HUD out of the note area and the lanes', () => {
    const canvas = document.createElement('canvas');
    const { ctx, rects, texts } = mockCtx();
    const r = new PlayfieldRenderer(canvas, { context: ctx, dpr: 1, keyLabels: ['D', 'F', 'J', 'K'] });
    r.draw(frame({
      notes: [tap(1000, 0, 0)],
      pressed: [true, true, false, false],
      effects: [ev(950, 0, 'PERFECT', 3), ev(990, 1, 'GREAT', -40)],
    }));
    // Everything after the judge line must be clipped (effects band or gutters) and must not
    // touch the lanes inside the note area.
    const judgeIdx = rects.findIndex((x) => x.style === '#ff4d6d' && x.y === 610);
    expect(judgeIdx).toBeGreaterThan(0);
    const after = rects.slice(judgeIdx + 1);
    expect(after.length).toBeGreaterThan(0); // hit flashes
    for (const x of after) {
      expect(x.clipped).toBe(true);
      const inLanes = x.x + x.w > 80 && x.x < 400;
      if (inLanes) expect(x.y).toBeGreaterThanOrEqual(640);
    }
    expect(texts).toContain('GREAT');
    expect(texts).toContain('EARLY 40ms');
    expect(texts).toContain('0123456');
    expect(texts).toContain('96.28%');
    expect(texts).toContain('42');
    expect(texts).toContain('NEON DRIVE');
    expect(texts).toContain('D');
  });

  it('computes progress from durationMs when provided', () => {
    const canvas = document.createElement('canvas');
    const { ctx, texts } = mockCtx();
    new PlayfieldRenderer(canvas, { context: ctx, dpr: 1 })
      .draw(frame({ now: 30000, durationMs: 60000 }));
    expect(texts).toContain('50%');
  });

  it('re-sizes when devicePixelRatio changes', () => {
    const canvas = document.createElement('canvas');
    const { ctx } = mockCtx();
    const orig = window.devicePixelRatio;
    Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true });
    const r = new PlayfieldRenderer(canvas, { context: ctx });
    expect(canvas.width).toBe(480);
    Object.defineProperty(window, 'devicePixelRatio', { value: 1.5, configurable: true });
    r.draw(frame());
    expect(canvas.width).toBe(720);
    expect(canvas.height).toBe(1080);
    Object.defineProperty(window, 'devicePixelRatio', { value: orig, configurable: true });
  });
});
