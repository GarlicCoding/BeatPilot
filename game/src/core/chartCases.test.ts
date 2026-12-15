// Shared chart-validation fixtures (spec/chart_cases/), also run by ai/tests/test_chart_cases.py,
// so that `parseChart` and Python's `validate_chart` can never drift apart again.
//
// Case file: { description, input, expect } with expect = { valid: true, notes?: Note[] } or
// { valid: false, path: string, match?: string }. Non-finite numbers, which strict JSON cannot
// express, are written as {"$float": "NaN" | "Infinity" | "-Infinity"}.

import { describe, expect, it } from 'vitest';
import { ChartError, parseChart } from './chart';

interface ChartCase {
  description: string;
  input: unknown;
  expect: { valid: true; notes?: unknown[] } | { valid: false; path: string; match?: string };
}

const CASE_FILES = import.meta.glob('../../../spec/chart_cases/*/*.json', {
  eager: true,
  import: 'default',
}) as Record<string, ChartCase>;

const FLOATS: Record<string, number> = { NaN: NaN, Infinity: Infinity, '-Infinity': -Infinity };

/** Replace {"$float": ...} markers by the corresponding non-finite number. */
function decode(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(decode);
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length === 1 && keys[0] === '$float') return FLOATS[o.$float as string];
    return Object.fromEntries(keys.map((k) => [k, decode(o[k])]));
  }
  return v;
}

const cases = Object.entries(CASE_FILES)
  .map(([file, c]) => ({ name: file.replace(/^.*chart_cases\//, '').replace(/\.json$/, ''), c }))
  .sort((a, b) => a.name.localeCompare(b.name));

describe('spec/chart_cases', () => {
  it('has a meaningful inventory', () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
    for (const { name, c } of cases) {
      expect(Object.keys(c).sort(), name).toEqual(['description', 'expect', 'input']);
      expect(c.expect.valid, name).toBe(name.startsWith('valid/'));
    }
  });

  it.each(cases)('$name', ({ c }) => {
    const input = decode(c.input);
    if (c.expect.valid) {
      const chart = parseChart(input);
      if (c.expect.notes) expect(chart.notes).toEqual(c.expect.notes);
      return;
    }
    let err: unknown;
    try {
      parseChart(input);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ChartError);
    const ce = err as ChartError;
    expect(ce.path).toBe(c.expect.path);
    expect(ce.message.startsWith(`${c.expect.path}: `)).toBe(true);
    if (c.expect.match !== undefined) expect(ce.message).toContain(c.expect.match);
  });
});
