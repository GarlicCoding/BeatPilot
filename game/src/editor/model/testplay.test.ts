import { describe, expect, it } from 'vitest';
import type { Chart, Note } from '../../core/types';
import { defaultMeta } from './doc';
import { difficultySweep, simulateAutoplay } from './testplay';

function chart(): Chart {
  const notes: Note[] = [];
  for (let i = 0; i < 40; i++) notes.push({ t: 500 + i * 125, lane: (i % 4) as 0 | 1 | 2 | 3, type: 'tap' });
  notes.push({ t: 6000, lane: 1, type: 'hold', dur: 500 });
  return { version: 1, meta: { ...defaultMeta(), lengthMs: 7000 }, notes };
}

describe('simulateAutoplay', () => {
  it('perfect bot gets 1,000,000 / S / full combo', () => {
    const r = simulateAutoplay(chart());
    expect(r.score.score).toBe(1_000_000);
    expect(r.score.judged).toBe(42);
    expect(r.score.total).toBe(42);
    expect(r.rank).toBe('S');
    expect(r.fullCombo).toBe(true);
  });

  it('humanized play is deterministic and not better than perfect', () => {
    const a = simulateAutoplay(chart(), { humanize: 40, seed: 3 });
    const b = simulateAutoplay(chart(), { humanize: 40, seed: 3 });
    expect(a).toEqual(b);
    expect(a.score.accuracy).toBeLessThan(100);
    expect(a.score.judged).toBe(42);
  });

  it('difficultySweep returns one result per level, accuracy trending down', () => {
    const rs = difficultySweep(chart(), [0, 20, 80]);
    expect(rs.map((r) => r.humanize)).toEqual([0, 20, 80]);
    expect(rs[0].score.accuracy).toBeGreaterThanOrEqual(rs[2].score.accuracy);
  });
});
