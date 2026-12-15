import { describe, expect, it } from 'vitest';
import type { Chart } from '../../core/types';
import { defaultMeta } from './doc';
import { DRAFT_KEY, clearDraft, defaultStorage, loadDraft, saveDraft } from './storage';

class MemStorage {
  data = new Map<string, string>();
  getItem(k: string) { return this.data.get(k) ?? null; }
  setItem(k: string, v: string) { this.data.set(k, v); }
  removeItem(k: string) { this.data.delete(k); }
}

const chart: Chart = { version: 1, meta: defaultMeta(), notes: [{ t: 0, lane: 0, type: 'tap' }, { t: 0, lane: 0, type: 'tap' }] };

describe('draft storage', () => {
  it('saves and restores (even invalid work-in-progress charts)', () => {
    const s = new MemStorage();
    expect(saveDraft(s, chart, { division: 8, pxPerMs: 0.3, scrollMs: 100 }, 42)).toBe(true);
    const d = loadDraft(s)!;
    expect(d.chart).toEqual(chart);
    expect(d.prefs).toEqual({ division: 8, pxPerMs: 0.3, scrollMs: 100 });
    expect(d.savedAt).toBe(42);
    clearDraft(s);
    expect(loadDraft(s)).toBeNull();
  });

  it('survives broken or throwing storage', () => {
    const s = new MemStorage();
    s.setItem(DRAFT_KEY, '{not json');
    expect(loadDraft(s)).toBeNull();
    s.setItem(DRAFT_KEY, JSON.stringify({ chart: 5 }));
    expect(loadDraft(s)).toBeNull();
    const bad = {
      getItem() { throw new Error('denied'); },
      setItem() { throw new Error('quota'); },
      removeItem() { throw new Error('denied'); },
    };
    expect(saveDraft(bad, chart)).toBe(false);
    expect(loadDraft(bad)).toBeNull();
    expect(() => clearDraft(bad)).not.toThrow();
    expect(saveDraft(null, chart)).toBe(false);
    expect(loadDraft(null)).toBeNull();
  });

  it('ignores malformed prefs', () => {
    const s = new MemStorage();
    s.setItem(DRAFT_KEY, JSON.stringify({ chart, prefs: { division: 'x' } }));
    expect(loadDraft(s)!.prefs).toEqual({});
  });

  it('defaultStorage returns localStorage in jsdom', () => {
    expect(defaultStorage()).not.toBeNull();
  });
});
