import { describe, expect, it } from 'vitest';
import { defaultMeta, type EditorDoc, type EditorNote } from './doc';
import { chartStats, validateDoc } from './validate';

const d = (notes: EditorNote[], meta = defaultMeta()): EditorDoc => ({ meta, notes });

describe('validateDoc', () => {
  it('accepts a valid chart and returns the parsed chart', () => {
    const r = validateDoc(d([
      { id: 1, t: 0, lane: 0, type: 'tap' },
      { id: 2, t: 61, lane: 0, type: 'hold', dur: 100 },
      { id: 3, t: 222, lane: 0, type: 'tap' },
    ]));
    expect(r.issues).toEqual([]);
    expect(r.chart?.notes).toHaveLength(3);
    expect(r.badIds.size).toBe(0);
  });

  it('reports an empty chart', () => {
    const r = validateDoc(d([]));
    expect(r.chart).toBeNull();
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0].message).toMatch(/no notes/);
  });

  it('reports every overlap with both note ids', () => {
    const r = validateDoc(d([
      { id: 1, t: 0, lane: 0, type: 'tap' },
      { id: 2, t: 60, lane: 0, type: 'tap' }, // gap must be > 60
      { id: 3, t: 1000, lane: 2, type: 'hold', dur: 500 },
      { id: 4, t: 1200, lane: 2, type: 'tap' }, // inside hold
      { id: 5, t: 3000, lane: 3, type: 'tap' },
      { id: 6, t: 3000, lane: 3, type: 'tap' }, // duplicate
    ]));
    const errors = r.issues.filter((i) => i.severity === 'error');
    expect(errors).toHaveLength(3);
    expect(errors[0].noteIds).toEqual([1, 2]);
    expect(errors[1].message).toMatch(/inside a hold/);
    expect(errors[2].message).toMatch(/Duplicate/);
    expect([...r.badIds].sort()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(r.chart).toBeNull();
  });

  it('a note after a long hold is checked against the hold end', () => {
    const r = validateDoc(d([
      { id: 1, t: 0, lane: 1, type: 'hold', dur: 2000 },
      { id: 2, t: 500, lane: 1, type: 'tap' },
      { id: 3, t: 1500, lane: 1, type: 'tap' },
    ]));
    expect(r.badIds.has(3)).toBe(true);
  });

  it('reports short holds', () => {
    const r = validateDoc(d([{ id: 1, t: 0, lane: 0, type: 'hold', dur: 50 }]));
    expect(r.issues[0].message).toMatch(/≥ 100/);
    expect(r.badIds.has(1)).toBe(true);
  });

  it('surfaces meta errors from parseChart', () => {
    const r = validateDoc(d([{ id: 1, t: 0, lane: 0, type: 'tap' }], { ...defaultMeta(), id: 'Bad Id', title: 'x' }));
    expect(r.chart).toBeNull();
    expect(r.issues[0].message).toMatch(/^id: must be a lowercase slug/);
    const r2 = validateDoc(d([{ id: 1, t: 0, lane: 0, type: 'tap' }], { ...defaultMeta(), title: '' }));
    expect(r2.issues[0].message).toMatch(/title/);
  });

  it('warns (but stays valid) when notes run past the song length', () => {
    const r = validateDoc(d([{ id: 1, t: 5000, lane: 0, type: 'tap' }], { ...defaultMeta(), lengthMs: 1000 }));
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0].severity).toBe('warning');
    expect(r.chart).not.toBeNull();
  });
});

describe('chartStats', () => {
  it('counts notes, judgments, duration and density', () => {
    const s = chartStats([
      { id: 1, t: 0, lane: 0, type: 'tap' },
      { id: 2, t: 100, lane: 1, type: 'tap' },
      { id: 3, t: 200, lane: 2, type: 'hold', dur: 3000 },
      { id: 4, t: 2000, lane: 3, type: 'tap' },
    ], 1000);
    expect(s).toMatchObject({ taps: 3, holds: 1, judgments: 5, durationMs: 3200 });
    expect(s.nps).toBeCloseTo(2);
    expect(s.peakNps).toBe(3);
  });
  it('handles empty and single-note charts', () => {
    expect(chartStats([], 1000)).toMatchObject({ nps: 0, peakNps: 0, durationMs: 1000 });
    expect(chartStats([{ id: 1, t: 0, lane: 0, type: 'tap' }], 1000).nps).toBe(1);
  });
});
