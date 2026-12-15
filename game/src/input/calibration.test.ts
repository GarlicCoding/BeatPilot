import { describe, expect, it } from 'vitest';
import { OffsetCalibrator } from './calibration';

describe('OffsetCalibrator', () => {
  it('returns 0 with no taps', () => {
    const c = new OffsetCalibrator();
    expect(c.suggestedOffset()).toBe(0);
    expect(c.spread()).toBe(0);
  });

  it('uses the median', () => {
    const c = new OffsetCalibrator();
    [10, 30, 20].forEach((d) => c.addTap(d));
    expect(c.suggestedOffset()).toBe(20);
    c.addTap(25);
    expect(c.suggestedOffset()).toBe(23); // (20+25)/2 = 22.5 -> 23
  });

  it('rejects outliers', () => {
    const c = new OffsetCalibrator();
    [-22, -18, -20, -21, -19, -20, 250, -300].forEach((d) => c.addTap(d));
    expect(c.inliers()).toEqual([-22, -21, -20, -20, -19, -18]);
    expect(c.suggestedOffset()).toBe(-20);
    expect(c.spread()).toBeGreaterThan(0);
    expect(c.spread()).toBeLessThan(3);
  });

  it('ignores invalid and far-off taps', () => {
    const c = new OffsetCalibrator({ maxAbsDeltaMs: 200 });
    expect(c.addTap(NaN)).toBe(false);
    expect(c.addTap(Infinity)).toBe(false);
    expect(c.addTap(500)).toBe(false);
    expect(c.addTap(40)).toBe(true);
    expect(c.count).toBe(1);
    expect(c.suggestedOffset()).toBe(40);
  });

  it('does not reject tiny deviations from a perfectly consistent tapper', () => {
    const c = new OffsetCalibrator();
    [15, 15, 15, 15, 16].forEach((d) => c.addTap(d));
    expect(c.inliers()).toHaveLength(5);
  });

  it('resets and avoids -0', () => {
    const c = new OffsetCalibrator();
    c.addTap(-0.2);
    expect(Object.is(c.suggestedOffset(), 0)).toBe(true);
    c.reset();
    expect(c.count).toBe(0);
  });
});
