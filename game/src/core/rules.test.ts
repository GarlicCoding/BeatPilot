import { describe, expect, it } from 'vitest';
import { rules } from './rules';
import rulesJson from '../../../spec/rules.json';

describe('rules', () => {
  it('mirrors spec/rules.json exactly', () => {
    expect(rules).toEqual(rulesJson);
  });

  it('has the SPEC §3 windows and weights', () => {
    expect(rules.windows).toEqual({ PERFECT: 35, GREAT: 70, GOOD: 110 });
    expect(rules.weights).toEqual({ PERFECT: 1, GREAT: 0.7, GOOD: 0.3, MISS: 0 });
    expect(rules.holdReleaseTolerance).toBe(110);
  });

  it('has rank thresholds sorted descending', () => {
    const t = rules.ranks.map(([, v]) => v);
    expect([...t].sort((a, b) => b - a)).toEqual(t);
  });

  it('is frozen', () => {
    expect(Object.isFrozen(rules)).toBe(true);
    expect(Object.isFrozen(rules.windows)).toBe(true);
    expect(() => {
      (rules.windows as { PERFECT: number }).PERFECT = 1;
    }).toThrow();
  });
});
