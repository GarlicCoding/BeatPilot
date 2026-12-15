import { describe, expect, it } from 'vitest';
import type { Chart, Note } from '../../core/types';
import { defaultMeta } from './doc';
import { LiveTestPlay } from './livetest';
import { simulateAutoplay } from './testplay';

function chart(): Chart {
  const notes: Note[] = [];
  for (let i = 0; i < 24; i++) notes.push({ t: 500 + i * 125, lane: (i % 4) as 0 | 1 | 2 | 3, type: 'tap' });
  notes.push({ t: 4000, lane: 2, type: 'hold', dur: 500 });
  return { version: 1, meta: { ...defaultMeta(), lengthMs: 5000 }, notes };
}

describe('LiveTestPlay', () => {
  it('judges notes progressively as the playhead advances', () => {
    const lt = new LiveTestPlay(chart());
    expect(lt.advance(400)).toEqual([]);
    const evs = lt.advance(800);
    expect(evs.length).toBeGreaterThan(0);
    expect(evs.every((e) => e.judgment === 'PERFECT')).toBe(true);
    expect(lt.headOf(0)).toBe('PERFECT');
    expect(lt.headOf(23)).toBeNull();
    expect(lt.advance(700)).toEqual([]); // time going backwards is ignored
    expect(lt.done).toBe(false);
  });

  it('frame-by-frame play matches the headless simulation', () => {
    for (const humanize of [0, 30]) {
      const lt = new LiveTestPlay(chart(), { humanize, seed: 3 });
      for (let t = 0; t <= lt.endMs; t += 16.7) lt.advance(t);
      lt.finish();
      const sim = simulateAutoplay(chart(), { humanize, seed: 3 });
      expect(lt.done).toBe(true);
      expect(lt.score).toEqual(sim.score);
      expect(lt.rank).toBe(sim.rank);
    }
  });

  it('keeps a bounded list of recent judgments', () => {
    const lt = new LiveTestPlay(chart());
    lt.finish();
    expect(lt.recent.length).toBe(26);
    expect(lt.score.score).toBe(1_000_000);
  });
});
