/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import type { Chart, IJudgeEngine, InputEvent, Note } from '../core/types';
import { autoplayReplay, TAP_HOLD_MS } from './autoplay';
import { gaussian, mulberry32 } from './prng';

function makeChart(notes: Note[], id = 'test'): Chart {
  return {
    version: 1,
    meta: {
      id, title: 'T', artist: 'A', bpm: 120, offsetMs: 0, level: 1, lengthMs: 20000,
      audio: { type: 'synth', seed: 1, style: 'x' },
    },
    notes,
  };
}

/** Mixed chart: streams, chords, holds, a tight same-lane pair. */
const chart = makeChart([
  { t: 1000, lane: 0, type: 'tap' },
  { t: 1000, lane: 3, type: 'tap' },
  { t: 1100, lane: 0, type: 'tap' }, // next same-lane note 100ms later -> release before it
  { t: 1250, lane: 1, type: 'hold', dur: 500 },
  { t: 1500, lane: 2, type: 'tap' },
  { t: 1820, lane: 1, type: 'tap' },
  { t: 2000, lane: 2, type: 'hold', dur: 1000 },
  { t: 2100, lane: 3, type: 'tap' },
  { t: 3200, lane: 0, type: 'tap' },
]);

/** Asserts per-lane events strictly alternate down/up with increasing times, ending up. */
function expectWellFormed(events: InputEvent[]): void {
  for (let i = 1; i < events.length; i++) expect(events[i].t).toBeGreaterThanOrEqual(events[i - 1].t);
  for (let lane = 0; lane < 4; lane++) {
    const ev = events.filter((e) => e.lane === lane);
    ev.forEach((e, i) => {
      expect(e.down).toBe(i % 2 === 0);
      if (i > 0) expect(e.t).toBeGreaterThan(ev[i - 1].t);
    });
    expect(ev.length % 2).toBe(0);
  }
  for (const e of events) expect(Number.isInteger(e.t)).toBe(true);
}

describe('prng', () => {
  it('mulberry32 is deterministic and in [0,1)', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    for (let i = 0; i < 1000; i++) {
      const x = a();
      expect(x).toBe(b());
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
    expect(mulberry32(1)()).not.toBe(mulberry32(2)());
  });

  it('gaussian has roughly the requested mean and std', () => {
    const g = gaussian(mulberry32(7), 5, 20);
    const n = 20000;
    const xs = Array.from({ length: n }, g);
    const mean = xs.reduce((s, x) => s + x, 0) / n;
    const std = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / n);
    expect(mean).toBeCloseTo(5, 0);
    expect(Math.abs(std - 20)).toBeLessThan(0.6);
  });
});

describe('autoplayReplay', () => {
  it('perfect bot presses exactly on note times', () => {
    const r = autoplayReplay(chart);
    expect(r.chartId).toBe('test');
    expect(r.player).toBe('autoplay');
    expect(r.events).toHaveLength(chart.notes.length * 2);
    const downs = r.events.filter((e) => e.down).map((e) => `${e.t}:${e.lane}`).sort();
    expect(downs).toEqual(chart.notes.map((n) => `${n.t}:${n.lane}`).sort());
    expectWellFormed(r.events);
  });

  it('releases taps after 60ms or before the next same-lane note; holds at end', () => {
    const r = autoplayReplay(chart);
    const ups = (lane: number) => r.events.filter((e) => e.lane === lane && !e.down).map((e) => e.t);
    expect(ups(0)).toEqual([1000 + TAP_HOLD_MS, 1100 + TAP_HOLD_MS, 3200 + TAP_HOLD_MS]);
    expect(ups(1)).toEqual([1750, 1820 + TAP_HOLD_MS]);
    expect(ups(2)).toEqual([1500 + TAP_HOLD_MS, 3000]);

    const tight = autoplayReplay(makeChart([
      { t: 0, lane: 1, type: 'tap' },
      { t: 40, lane: 1, type: 'tap' },
    ]));
    expect(tight.events).toEqual([
      { t: 0, lane: 1, down: true },
      { t: 39, lane: 1, down: false },
      { t: 40, lane: 1, down: true },
      { t: 40 + TAP_HOLD_MS, lane: 1, down: false },
    ]);
  });

  it('humanize is seeded, reproducible and stays well-formed', () => {
    const a = autoplayReplay(chart, { humanize: 20, seed: 3 });
    const b = autoplayReplay(chart, { humanize: 20, seed: 3 });
    const c = autoplayReplay(chart, { humanize: 20, seed: 4 });
    expect(a).toEqual(b);
    expect(a.events).not.toEqual(c.events);
    expect(a.events.filter((e) => e.down).some((e) => !chart.notes.some((n) => n.t === e.t))).toBe(true);
    // Extreme jitter still never yields overlapping key states.
    for (let seed = 0; seed < 20; seed++) {
      expectWellFormed(autoplayReplay(chart, { humanize: 150, seed }).events);
    }
  });

  it('handles empty and unsorted charts', () => {
    expect(autoplayReplay(makeChart([])).events).toEqual([]);
    const unsorted = makeChart([...chart.notes].reverse());
    expect(autoplayReplay(unsorted).events).toEqual(autoplayReplay(chart).events);
  });
});

// --- Integration with the real JudgeEngine (skipped if the module is unavailable). ---
const judgeModules = import.meta.glob('../core/judge.ts');
const judgeLoader = judgeModules['../core/judge.ts'];

/** Runs a replay through a judge engine in time order, then flushes to the end. */
function runReplay(engine: IJudgeEngine, events: InputEvent[], endMs: number): void {
  for (const e of events) {
    engine.update(e.t);
    engine.input(e);
  }
  engine.update(endMs);
}

describe.skipIf(!judgeLoader)('autoplay vs JudgeEngine', () => {
  type JudgeCtor = new (c: Chart) => IJudgeEngine;
  const load = async (): Promise<JudgeCtor> =>
    ((await judgeLoader!()) as { JudgeEngine: JudgeCtor }).JudgeEngine;

  it('perfect bot scores 100% / 1,000,000 with full combo', async () => {
    const JudgeEngine = await load();
    const engine = new JudgeEngine(chart);
    runReplay(engine, autoplayReplay(chart).events, 10000);
    const s = engine.score;
    expect(s.total).toBe(11); // 7 taps + 2 * 2 holds
    expect(s.judged).toBe(s.total);
    expect(s.counts.PERFECT).toBe(s.total);
    expect(s.score).toBe(1_000_000);
    expect(s.maxCombo).toBe(s.total);
    expect(engine.isFinished()).toBe(true);
  });

  it('humanized bot judges every note and scores below perfect', async () => {
    const JudgeEngine = await load();
    const engine = new JudgeEngine(chart);
    runReplay(engine, autoplayReplay(chart, { humanize: 30, seed: 11 }).events, 10000);
    expect(engine.score.judged).toBe(engine.score.total);
    expect(engine.score.score).toBeLessThan(1_000_000);
    expect(engine.score.score).toBeGreaterThan(0);
  });
});
