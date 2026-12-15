import { describe, expect, it } from 'vitest';
import {
  beatMs, divisionLabel, gridLines, isOnGrid, lineKind, snapTime, stepGrid, stepMs, stepsPerBeat, visibleDivision,
} from './grid';

const g = (bpm = 120, offsetMs = 0, division = 16) => ({ bpm, offsetMs, division });

describe('grid basics', () => {
  it('beat and step lengths', () => {
    expect(beatMs(120)).toBe(500);
    expect(stepsPerBeat(4)).toBe(1);
    expect(stepsPerBeat(16)).toBe(4);
    expect(stepsPerBeat(12)).toBe(3);
    expect(stepMs(g(120, 0, 16))).toBe(125);
    expect(stepMs(g(120, 0, 12))).toBeCloseTo(166.667, 2);
    expect(divisionLabel(16)).toBe('1/16');
  });

  it('rejects invalid input', () => {
    expect(() => beatMs(0)).toThrow(RangeError);
    expect(() => beatMs(NaN)).toThrow(RangeError);
    expect(() => stepsPerBeat(3)).toThrow(RangeError);
  });
});

describe('snapTime', () => {
  it('snaps to the nearest line and returns integers', () => {
    expect(snapTime(0, g())).toBe(0);
    expect(snapTime(60, g())).toBe(0);
    expect(snapTime(63, g())).toBe(125);
    expect(snapTime(990, g(120, 0, 4))).toBe(1000);
    expect(snapTime(240, g(120, 0, 4))).toBe(0);
  });

  it('respects the offset', () => {
    expect(snapTime(110, g(120, 100, 4))).toBe(100);
    expect(snapTime(580, g(120, 100, 4))).toBe(600);
  });

  it('rounds fractional grids (triplets, odd bpm) to whole ms', () => {
    const t = snapTime(170, g(120, 0, 12));
    expect(t).toBe(167);
    expect(Number.isInteger(snapTime(1234.5, g(133, 7, 16)))).toBe(true);
  });

  it('never goes negative, even with a positive offset', () => {
    expect(snapTime(-50, g())).toBe(0);
    expect(snapTime(10, g(120, 300, 4))).toBe(300); // line at -200 is before 0
  });

  it('isOnGrid tolerates integer rounding', () => {
    expect(isOnGrid(167, g(120, 0, 12))).toBe(true);
    expect(isOnGrid(333, g(120, 0, 12))).toBe(true);
    expect(isOnGrid(200, g(120, 0, 12))).toBe(false);
  });
});

describe('stepGrid', () => {
  it('moves to the strictly next/previous line', () => {
    expect(stepGrid(0, 1, g())).toBe(125);
    expect(stepGrid(125, 1, g())).toBe(250);
    expect(stepGrid(130, 1, g())).toBe(250);
    expect(stepGrid(130, -1, g())).toBe(125);
    expect(stepGrid(250, -1, g())).toBe(125);
  });

  it('treats rounded triplet times as on-grid', () => {
    expect(stepGrid(167, 1, g(120, 0, 12))).toBe(333);
    expect(stepGrid(333, -1, g(120, 0, 12))).toBe(167);
  });

  it('clamps at zero', () => {
    expect(stepGrid(0, -1, g())).toBe(0);
  });
});

describe('gridLines', () => {
  it('classifies bar / beat / sub lines', () => {
    expect(lineKind(0, 16)).toBe('bar');
    expect(lineKind(4, 16)).toBe('beat');
    expect(lineKind(1, 16)).toBe('sub');
    expect(lineKind(16, 16)).toBe('bar');
    expect(lineKind(-16, 16)).toBe('bar');
    expect(lineKind(-4, 16)).toBe('beat');
  });

  it('lists lines in range with bar numbers', () => {
    const lines = gridLines(0, 2000, g(120, 0, 4));
    expect(lines.map((l) => l.t)).toEqual([0, 500, 1000, 1500, 2000]);
    expect(lines.map((l) => l.kind)).toEqual(['bar', 'beat', 'beat', 'beat', 'bar']);
    expect(lines[0].bar).toBe(1);
    expect(lines[4].bar).toBe(2);
  });

  it('skips negative times and honours the offset', () => {
    const lines = gridLines(-1000, 1000, g(120, 250, 4));
    expect(lines.map((l) => l.t)).toEqual([250, 750]);
    expect(lines[0].kind).toBe('bar');
  });

  it('is capped by maxLines and empty for inverted ranges', () => {
    expect(gridLines(0, 1e7, g(), 100)).toHaveLength(100);
    expect(gridLines(500, 100, g())).toEqual([]);
  });
});

describe('visibleDivision', () => {
  it('keeps the snap division when lines are far apart', () => {
    expect(visibleDivision(16, 120, 0.5)).toBe(16); // 125 ms * 0.5 = 62 px
  });
  it('coarsens along aligned divisions when zoomed out', () => {
    expect(visibleDivision(16, 120, 0.04)).toBe(8); // 16th = 5px, 8th = 10px
    expect(visibleDivision(16, 120, 0.02)).toBe(4); // 8th = 5px, beat = 10px
    expect(visibleDivision(12, 120, 0.03)).toBe(4); // triplets fall back to beats
    expect(visibleDivision(16, 120, 0.005)).toBe(1); // bars only
  });
});
