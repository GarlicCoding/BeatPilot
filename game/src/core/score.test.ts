import { describe, expect, it } from 'vitest';
import { ScoreKeeper, rankFor } from './score';
import type { Judgment, JudgmentEvent } from './types';

const ev = (judgment: Judgment): JudgmentEvent => ({
  time: 0, noteIndex: 0, lane: 0, part: 'head', judgment, delta: null,
});

function keeperWith(total: number, js: Judgment[]): ScoreKeeper {
  const k = new ScoreKeeper(total);
  for (const j of js) k.apply(ev(j));
  return k;
}

describe('rankFor', () => {
  it.each([
    [100, 'S'], [95, 'S'], [94.99, 'A'], [90, 'A'], [89.999, 'B'], [80, 'B'],
    [79.9, 'C'], [70, 'C'], [69.99, 'D'], [0, 'D'],
  ])('accuracy %f -> %s', (acc, rank) => {
    expect(rankFor(acc)).toBe(rank);
  });

  it('tolerates floating-point error just below a threshold', () => {
    expect(rankFor(94.99999999999999)).toBe('S');
  });
});

describe('ScoreKeeper', () => {
  it('starts empty', () => {
    const s = new ScoreKeeper(10).state;
    expect(s).toEqual({
      score: 0, accuracy: 0, combo: 0, maxCombo: 0,
      counts: { PERFECT: 0, GREAT: 0, GOOD: 0, MISS: 0 }, judged: 0, total: 10,
    });
  });

  it('all PERFECT = 1,000,000 / 100% / S / full combo', () => {
    const k = keeperWith(4, ['PERFECT', 'PERFECT', 'PERFECT', 'PERFECT']);
    expect(k.state.score).toBe(1_000_000);
    expect(k.state.accuracy).toBe(100);
    expect(k.state.combo).toBe(4);
    expect(k.state.maxCombo).toBe(4);
    expect(k.rank()).toBe('S');
    expect(k.fullCombo()).toBe(true);
  });

  it('weights judgments (1, 0.7, 0.3, 0)', () => {
    const k = keeperWith(4, ['PERFECT', 'GREAT', 'GOOD', 'MISS']);
    // Σw = 2.0 → 50%
    expect(k.state.accuracy).toBeCloseTo(50, 10);
    expect(k.state.score).toBe(500_000);
    expect(k.state.counts).toEqual({ PERFECT: 1, GREAT: 1, GOOD: 1, MISS: 1 });
    expect(k.state.judged).toBe(4);
    expect(k.rank()).toBe('D');
    expect(k.fullCombo()).toBe(false);
  });

  it('combo resets on MISS and maxCombo is kept', () => {
    const k = keeperWith(10, ['GOOD', 'GREAT', 'PERFECT', 'MISS', 'PERFECT', 'MISS']);
    expect(k.state.combo).toBe(0);
    expect(k.state.maxCombo).toBe(3);
    k.apply(ev('GOOD'));
    expect(k.state.combo).toBe(1);
    expect(k.state.maxCombo).toBe(3);
  });

  it('accuracy is relative to the chart total N (live)', () => {
    const k = keeperWith(4, ['PERFECT']);
    expect(k.state.accuracy).toBe(25);
    expect(k.state.score).toBe(250_000);
  });

  it('rounds the score half up', () => {
    // 1 PERFECT out of 16000 → 62.5 → 63
    expect(keeperWith(16000, ['PERFECT']).state.score).toBe(63);
    // 1 GOOD out of 3 → 100000 exactly
    expect(keeperWith(3, ['GOOD']).state.score).toBe(100_000);
    // 2 out of 3 → 666666.67 → 666667
    expect(keeperWith(3, ['PERFECT', 'PERFECT']).state.score).toBe(666_667);
  });

  it('is order-independent for Σweight (computed from counts)', () => {
    const a = keeperWith(7, ['GREAT', 'GOOD', 'GREAT', 'GOOD', 'GREAT', 'GOOD', 'GREAT']).state;
    const b = keeperWith(7, ['GOOD', 'GOOD', 'GOOD', 'GREAT', 'GREAT', 'GREAT', 'GREAT']).state;
    expect(a.accuracy).toBe(b.accuracy);
    expect(a.score).toBe(b.score);
  });

  it('handles an empty chart without NaN', () => {
    const k = new ScoreKeeper(0);
    expect(k.state.score).toBe(0);
    expect(k.state.accuracy).toBe(0);
    expect(k.fullCombo()).toBe(true);
  });

  it('returns snapshots, not live references', () => {
    const k = new ScoreKeeper(2);
    const s = k.state;
    k.apply(ev('PERFECT'));
    expect(s.counts.PERFECT).toBe(0);
    expect(k.state.counts.PERFECT).toBe(1);
  });

  it('rejects an invalid total', () => {
    expect(() => new ScoreKeeper(-1)).toThrow(RangeError);
    expect(() => new ScoreKeeper(1.5)).toThrow(RangeError);
  });

  it('ranks at the exact 95% boundary with 0.7 weights', () => {
    // 5 PERFECT... choose N=20: 17 PERFECT + 3 × ... need Σw = 19: 18 PERFECT + 1 GREAT + 1 GOOD
    const js: Judgment[] = [...Array(18).fill('PERFECT'), 'GREAT', 'GOOD'];
    const k = keeperWith(20, js);
    expect(k.state.accuracy).toBeCloseTo(95, 9);
    expect(k.rank()).toBe('S');
  });
});
