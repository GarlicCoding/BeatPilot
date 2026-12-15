// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JudgmentEvent, ScoreState } from '../core/types';
import { _resetI18nForTests, setLocale } from '../i18n';
import {
  HUMAN_PLAYER,
  MAX_JUDGED_DELTA_MS,
  RECORDS_SCHEMA_VERSION,
  RECORDS_STORAGE_KEY,
  RecordStore,
  TimingCollector,
  analyzeTiming,
  deltasFromEvents,
  deltasFromNotes,
  describeOffsetHint,
  describeTiming,
  mergeRecords,
  migrateRecords,
  mountBestBadge,
  mountTimingChart,
  rankForAccuracy,
  sanitizeRecord,
  suggestedOffsetMs,
  timingHistogram,
  type RecordStorage,
} from './index';
import type { NoteState } from '../core/types';

// ------------------------------------------------------------------ helpers

class MemStorage implements RecordStorage {
  data = new Map<string, string>();
  writes = 0;
  getItem(k: string): string | null {
    return this.data.has(k) ? (this.data.get(k) as string) : null;
  }
  setItem(k: string, v: string): void {
    this.writes++;
    this.data.set(k, v);
  }
  removeItem(k: string): void {
    this.data.delete(k);
  }
}

/** Storage that rejects writes above `limit` characters (simulated quota). */
class QuotaStorage extends MemStorage {
  constructor(private limit: number) {
    super();
  }
  override setItem(k: string, v: string): void {
    if (v.length > this.limit) throw new Error('QuotaExceededError');
    super.setItem(k, v);
  }
}

const throwing: RecordStorage = {
  getItem() {
    throw new Error('SecurityError');
  },
  setItem() {
    throw new Error('SecurityError');
  },
};

function score(s: number, acc: number, maxCombo = 10, counts = { PERFECT: 8, GREAT: 1, GOOD: 1, MISS: 0 }): ScoreState {
  return { score: s, accuracy: acc, combo: 0, maxCombo, counts, judged: 10, total: 10 };
}

function clock(start = 1_000) {
  let t = start;
  return { now: () => t, tick: (ms = 1000) => (t += ms) };
}

function ev(delta: number | null, part: 'head' | 'tail' = 'head'): JudgmentEvent {
  return { time: 0, noteIndex: 0, lane: 0, part, judgment: 'PERFECT', delta } as JudgmentEvent;
}

beforeEach(() => {
  _resetI18nForTests();
  setLocale('en', { persist: false });
});
afterEach(() => {
  _resetI18nForTests();
  document.body.replaceChildren();
});

// ------------------------------------------------------------------ RecordStore

describe('RecordStore.submitResult', () => {
  it('first play is a new best with previousBest null', () => {
    const c = clock();
    const st = new RecordStore({ storage: new MemStorage(), now: c.now });
    const r = st.submitResult('song', HUMAN_PLAYER, score(900_000, 92.5, 50), 'A', false);
    expect(r.isNewBest).toBe(true);
    expect(r.previousBest).toBeNull();
    expect(r.record).toMatchObject({
      chartId: 'song', bestScore: 900_000, bestAccuracy: 92.5, bestRank: 'A', maxCombo: 50,
      playCount: 1, firstPlayed: 1000, lastPlayed: 1000, fullCombo: false,
    });
    expect(r.improved).toEqual({ score: true, accuracy: true, maxCombo: true, firstFullCombo: false });
  });

  it('keeps bests, counts plays, tracks fields independently', () => {
    const c = clock();
    const st = new RecordStore({ storage: new MemStorage(), now: c.now });
    st.submitResult('song', 'human', score(900_000, 92, 50), 'A', false);
    c.tick();
    const worse = st.submitResult('song', 'human', score(800_000, 95, 80), 'S', true);
    expect(worse.isNewBest).toBe(false);
    expect(worse.previousBest?.bestScore).toBe(900_000);
    expect(worse.improved).toEqual({ score: false, accuracy: true, maxCombo: true, firstFullCombo: true });
    expect(worse.record).toMatchObject({
      bestScore: 900_000, bestRank: 'A', bestAccuracy: 95, maxCombo: 80, fullCombo: true, playCount: 2,
      firstPlayed: 1000, lastPlayed: 2000,
    });
    c.tick();
    const better = st.submitResult('song', 'human', score(950_000, 94, 20, { PERFECT: 9, GREAT: 1, GOOD: 0, MISS: 0 }), 'A', false);
    expect(better.isNewBest).toBe(true);
    expect(better.previousBest?.playCount).toBe(2);
    expect(better.record.bestCounts).toEqual({ PERFECT: 9, GREAT: 1, GOOD: 0, MISS: 0 });
    expect(better.record.fullCombo).toBe(true); // sticky
    expect(better.record.maxCombo).toBe(80);
  });

  it('equal score is not a new best', () => {
    const st = new RecordStore({ storage: null });
    st.submitResult('s', 'human', score(500, 50), 'D', false);
    expect(st.submitResult('s', 'human', score(500, 50), 'D', false).isNewBest).toBe(false);
  });

  it('separates human and AI buckets', () => {
    const st = new RecordStore({ storage: null });
    st.submitResult('s', 'human', score(700_000, 85), 'B', false);
    const ai = st.submitResult('s', 'autoplay', score(1_000_000, 100), 'S', true);
    expect(ai.isNewBest).toBe(true);
    expect(ai.previousBest).toBeNull();
    expect(st.get('s')?.bestScore).toBe(700_000);
    expect(st.get('s', 'autoplay')?.bestScore).toBe(1_000_000);
    st.submitResult('s', 'vision', score(990_000, 99), 'S', false);
    expect(st.getBestAi('s')).toMatchObject({ player: 'autoplay', bestScore: 1_000_000 });
    expect(st.getBestAi('other')).toBeNull();
    expect(st.players()).toEqual(['autoplay', 'human', 'vision']);
  });

  it('sanitizes garbage input and rejects empty chartId', () => {
    const st = new RecordStore({ storage: null });
    const bad = { score: NaN, accuracy: 250, maxCombo: -3, counts: null } as unknown as ScoreState;
    const r = st.submitResult('s', '', bad, 'Z', 'yes' as unknown as boolean);
    expect(r.record).toMatchObject({ bestScore: 0, bestAccuracy: 100, maxCombo: 0, bestRank: 'S', fullCombo: false });
    expect(st.get('s', HUMAN_PLAYER)).not.toBeNull();
    expect(() => st.submitResult('', 'human', score(1, 1), 'D', false)).toThrow();
  });

  it('get/list return copies', () => {
    const st = new RecordStore({ storage: null });
    st.submitResult('s', 'human', score(1, 1), 'D', false);
    const r = st.get('s')!;
    r.bestScore = 999;
    r.bestCounts.PERFECT = 999;
    expect(st.get('s')?.bestScore).toBe(1);
    expect(st.list()[0].bestCounts.PERFECT).toBe(8);
  });
});

describe('RecordStore persistence', () => {
  it('persists and reloads', () => {
    const mem = new MemStorage();
    const a = new RecordStore({ storage: mem });
    a.submitResult('s', 'human', score(123, 45), 'D', false);
    expect(a.persistent).toBe(true);
    const blob = JSON.parse(mem.getItem(RECORDS_STORAGE_KEY)!);
    expect(blob.version).toBe(RECORDS_SCHEMA_VERSION);
    const b = new RecordStore({ storage: mem });
    expect(b.get('s')?.bestScore).toBe(123);
  });

  it('falls back to memory when storage throws', () => {
    const st = new RecordStore({ storage: throwing });
    expect(st.persistent).toBe(false);
    const r = st.submitResult('s', 'human', score(10, 10), 'D', false);
    expect(r.isNewBest).toBe(true);
    expect(st.get('s')?.bestScore).toBe(10);
    expect(st.lastError).toMatch(/SecurityError/);
  });

  it('works with storage: null (memory only)', () => {
    const st = new RecordStore({ storage: null });
    expect(st.persistent).toBe(false);
    st.submitResult('s', 'human', score(10, 10), 'D', false);
    expect(st.get('s')).not.toBeNull();
  });

  it('defaults to globalThis.localStorage', () => {
    localStorage.clear();
    const st = new RecordStore();
    st.submitResult('s', 'human', score(10, 10), 'D', false);
    expect(localStorage.getItem(RECORDS_STORAGE_KEY)).toContain('"s"');
    localStorage.clear();
  });

  it('starts fresh on corrupt JSON and overwrites it on next submit', () => {
    const mem = new MemStorage();
    mem.setItem(RECORDS_STORAGE_KEY, '{not json');
    const st = new RecordStore({ storage: mem });
    expect(st.list()).toEqual([]);
    st.submitResult('s', 'human', score(1, 1), 'D', false);
    expect(JSON.parse(mem.getItem(RECORDS_STORAGE_KEY)!).version).toBe(2);
  });

  it('never overwrites data from a newer schema', () => {
    const mem = new MemStorage();
    const future = JSON.stringify({ version: 99, whatever: true });
    mem.setItem(RECORDS_STORAGE_KEY, future);
    const st = new RecordStore({ storage: mem });
    expect(st.persistent).toBe(false);
    st.submitResult('s', 'human', score(1, 1), 'D', false);
    expect(st.get('s')).not.toBeNull();
    expect(mem.getItem(RECORDS_STORAGE_KEY)).toBe(future);
  });

  it('migrates v1 blobs and rewrites them as v2', () => {
    const mem = new MemStorage();
    mem.setItem(
      RECORDS_STORAGE_KEY,
      JSON.stringify({ version: 1, records: { a: { score: 900, accuracy: 96, rank: 'S', fc: true, maxCombo: 5, plays: 3, last: 50 } } }),
    );
    const st = new RecordStore({ storage: mem });
    expect(st.get('a')).toMatchObject({ bestScore: 900, bestAccuracy: 96, bestRank: 'S', fullCombo: true, playCount: 3, lastPlayed: 50 });
    expect(JSON.parse(mem.getItem(RECORDS_STORAGE_KEY)!).version).toBe(2);
  });

  it('enforces per-player cap evicting least recently played, never the new record', () => {
    const c = clock();
    const st = new RecordStore({ storage: new MemStorage(), maxChartsPerPlayer: 3, now: c.now });
    for (const id of ['a', 'b', 'c', 'd']) {
      st.submitResult(id, 'human', score(1, 1), 'D', false);
      c.tick();
    }
    expect(st.list().map((r) => r.chartId)).toEqual(['d', 'c', 'b']);
    // AI bucket has its own cap.
    st.submitResult('a', 'rl', score(1, 1), 'D', false);
    expect(st.list('rl')).toHaveLength(1);
  });

  it('enforces byte cap', () => {
    const c = clock();
    const mem = new MemStorage();
    const st = new RecordStore({ storage: mem, maxBytes: 1200, now: c.now });
    for (let i = 0; i < 30; i++) {
      st.submitResult(`chart-${i}`, 'human', score(1, 1), 'D', false);
      c.tick();
    }
    expect(mem.getItem(RECORDS_STORAGE_KEY)!.length).toBeLessThanOrEqual(1200);
    expect(st.get('chart-29')).not.toBeNull();
    expect(st.get('chart-0')).toBeNull();
  });

  it('recovers from quota errors by evicting old records', () => {
    const c = clock();
    const mem = new QuotaStorage(1500);
    const st = new RecordStore({ storage: mem, maxBytes: 1_000_000, now: c.now });
    for (let i = 0; i < 40; i++) {
      st.submitResult(`chart-${i}`, 'human', score(1, 1), 'D', false);
      c.tick();
    }
    expect(st.persistent).toBe(true);
    const saved = JSON.parse(mem.getItem(RECORDS_STORAGE_KEY)!);
    expect(saved.players.human['chart-39']).toBeDefined();
  });

  it('remove / clear / subscribe', () => {
    const st = new RecordStore({ storage: new MemStorage() });
    const fn = vi.fn();
    const off = st.subscribe(fn);
    st.submitResult('a', 'human', score(1, 1), 'D', false);
    st.submitResult('a', 'autoplay', score(1, 1), 'D', false);
    st.remove('a', 'human');
    expect(st.get('a')).toBeNull();
    expect(st.get('a', 'autoplay')).not.toBeNull();
    st.clear();
    expect(st.players()).toEqual([]);
    expect(fn).toHaveBeenCalledTimes(4);
    off();
    st.clear();
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it('a throwing subscriber does not break submit', () => {
    const st = new RecordStore({ storage: null });
    st.subscribe(() => {
      throw new Error('boom');
    });
    expect(() => st.submitResult('a', 'human', score(1, 1), 'D', false)).not.toThrow();
  });

  it('summary aggregates a player', () => {
    const st = new RecordStore({ storage: null });
    st.submitResult('a', 'human', score(1, 96), 'S', true);
    st.submitResult('b', 'human', score(1, 84), 'B', false);
    st.submitResult('b', 'human', score(0, 10), 'D', false);
    expect(st.summary()).toEqual({
      charts: 2, totalPlays: 3, fullCombos: 1, averageBestAccuracy: 90,
      ranks: { S: 1, A: 0, B: 1, C: 0, D: 0 },
    });
    expect(st.summary('nobody').charts).toBe(0);
  });

  it('export / import (replace and merge)', () => {
    const c = clock();
    const a = new RecordStore({ storage: null, now: c.now });
    a.submitResult('x', 'human', score(500, 90), 'A', false);
    const json = a.exportJson();
    const b = new RecordStore({ storage: null, now: c.now });
    b.submitResult('x', 'human', score(400, 95, 99), 'S', true);
    b.submitResult('y', 'human', score(1, 1), 'D', false);
    expect(b.importJson(json)).toBe(true);
    expect(b.get('x')).toMatchObject({ bestScore: 500, bestAccuracy: 95, fullCombo: true, maxCombo: 99 });
    expect(b.get('y')).not.toBeNull();
    expect(b.importJson(json, false)).toBe(true);
    expect(b.get('y')).toBeNull();
    expect(b.importJson('garbage')).toBe(false);
    expect(b.importJson(JSON.stringify({ version: 42 }))).toBe(false);
  });
});

describe('migration helpers', () => {
  it('migrateRecords statuses', () => {
    expect(migrateRecords('nope').status).toBe('invalid');
    expect(migrateRecords(null).status).toBe('invalid');
    expect(migrateRecords({ version: 'x' }).status).toBe('invalid');
    expect(migrateRecords({ version: 3 })).toEqual({ status: 'future', version: 3 });
    const v1 = migrateRecords({ records: { a: { score: 1 } } });
    expect(v1.status === 'ok' && v1.migratedFrom).toBe(1);
    const v2 = migrateRecords({ version: 2, players: { human: { a: { playCount: 1, bestScore: 5e9 } }, '': {} } });
    expect(v2.status).toBe('ok');
    if (v2.status === 'ok') {
      expect(v2.migratedFrom).toBeNull();
      expect(v2.blob.players.human.a.bestScore).toBe(1_000_000);
      expect(Object.keys(v2.blob.players)).toEqual(['human']);
    }
  });

  it('sanitizeRecord drops unusable records and fixes ranks', () => {
    expect(sanitizeRecord('a', { playCount: 0 })).toBeNull();
    expect(sanitizeRecord('', { playCount: 1 })).toBeNull();
    expect(sanitizeRecord('a', [])).toBeNull();
    expect(sanitizeRecord('a', { playCount: 1, bestAccuracy: 91, bestRank: '??' })?.bestRank).toBe('A');
  });

  it('rankForAccuracy boundaries', () => {
    expect([95, 94.99, 90, 80, 70, 69.9].map(rankForAccuracy)).toEqual(['S', 'A', 'A', 'B', 'C', 'D']);
  });

  it('mergeRecords takes field-wise bests', () => {
    const base = sanitizeRecord('a', { playCount: 2, bestScore: 10, bestAccuracy: 50, firstPlayed: 5, lastPlayed: 9 })!;
    const other = sanitizeRecord('a', { playCount: 1, bestScore: 20, bestAccuracy: 40, fullCombo: true, firstPlayed: 1, lastPlayed: 3 })!;
    expect(mergeRecords(base, other)).toMatchObject({
      bestScore: 20, bestAccuracy: 50, fullCombo: true, playCount: 2, firstPlayed: 1, lastPlayed: 9,
    });
  });
});

// ------------------------------------------------------------------ timing

describe('timing analysis', () => {
  it('extracts head deltas only', () => {
    const events = [ev(5), ev(null), ev(10, 'tail'), ev(-3), ev(NaN)];
    expect(deltasFromEvents(events)).toEqual([5, -3]);
    const col = new TimingCollector();
    col.push(events);
    col.push([ev(7)]);
    expect(col.deltas).toEqual([5, -3, 7]);
    col.reset();
    expect(col.deltas).toEqual([]);
    expect(deltasFromNotes([{ headDelta: 4 }, { headDelta: null }] as unknown as NoteState[])).toEqual([4]);
  });

  it('empty input', () => {
    const s = analyzeTiming([]);
    expect(s).toMatchObject({ count: 0, mean: 0, std: 0, suggestedOffsetAdjustMs: 0, reliable: false });
  });

  it('mean / std / median / early-late split', () => {
    const s = analyzeTiming([-10, -10, 0, 10, 30], { minSamples: 1 });
    expect(s.count).toBe(5);
    expect(s.mean).toBe(4);
    expect(s.median).toBe(0);
    expect(s.std).toBeCloseTo(Math.sqrt((196 * 2 + 16 + 36 + 676) / 5), 10);
    expect(s.earlyPct).toBe(40);
    expect(s.onTimePct).toBe(20);
    expect(s.latePct).toBe(40);
    expect(s.min).toBe(-10);
    expect(s.max).toBe(30);
  });

  it('suggests a positive offset for consistently late hits, negative for early', () => {
    const late = analyzeTiming(Array.from({ length: 30 }, (_, i) => 20 + (i % 3) - 1));
    expect(late.reliable).toBe(true);
    expect(late.suggestedOffsetAdjustMs).toBe(20);
    const early = analyzeTiming(Array.from({ length: 30 }, () => -12));
    expect(early.suggestedOffsetAdjustMs).toBe(-12);
  });

  it('no suggestion with few samples or small bias', () => {
    expect(analyzeTiming(Array(10).fill(30)).suggestedOffsetAdjustMs).toBe(0);
    expect(analyzeTiming(Array(40).fill(3)).suggestedOffsetAdjustMs).toBe(0);
    expect(Object.is(analyzeTiming(Array(40).fill(-2)).suggestedOffsetAdjustMs, 0)).toBe(true);
  });

  it('suggestedOffsetMs clamps to ±300', () => {
    expect(suggestedOffsetMs(10, { suggestedOffsetAdjustMs: 15 })).toBe(25);
    expect(suggestedOffsetMs(290, { suggestedOffsetAdjustMs: 50 })).toBe(300);
    expect(suggestedOffsetMs(NaN, { suggestedOffsetAdjustMs: -400 })).toBe(-300);
  });

  it('histogram bins, clamping and outliers', () => {
    const h = timingHistogram([-200, -MAX_JUDGED_DELTA_MS, 0, 5, MAX_JUDGED_DELTA_MS, 999, NaN], 10);
    expect(h.bins).toHaveLength(Math.ceil((2 * MAX_JUDGED_DELTA_MS) / 10));
    expect(h.bins.reduce((n, b) => n + b.count, 0)).toBe(6);
    expect(h.outliers).toBe(2);
    expect(h.bins[0].count).toBe(2);
    expect(h.bins[h.bins.length - 1].count).toBe(2);
    expect(h.peak).toBe(2);
    expect(timingHistogram([], -1, 0).binMs).toBe(10);
  });
});

// ------------------------------------------------------------------ widgets

describe('widgets', () => {
  // jsdom has no canvas backend; return null (the widget's documented no-context path) quietly.
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  });
  afterEach(() => vi.restoreAllMocks());

  it('mountTimingChart renders canvas + summary + hint and unmounts', () => {
    const root = document.createElement('div');
    document.body.append(root);
    const late = Array.from({ length: 30 }, () => 25);
    const chart = mountTimingChart(root, late, { dpr: 2, width: 200, height: 100 });
    expect(chart.canvas.width).toBe(400);
    expect(chart.canvas.height).toBe(200);
    expect(chart.stats.suggestedOffsetAdjustMs).toBe(25);
    expect(root.querySelector('.bp-rec-timing-stats')?.textContent).toContain('30 hits');
    const hint = root.querySelector<HTMLElement>('.bp-rec-timing-hint')!;
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toMatch(/late.*raising.*25 ms/);
    expect(chart.canvas.getAttribute('aria-label')).toMatch(/^Timing histogram: /);
    chart.update([0, 1, -1]);
    expect(chart.stats.count).toBe(3);
    expect(hint.hidden).toBe(true);
    chart();
    chart();
    expect(root.children).toHaveLength(0);
    expect(document.getElementById('bp-records-style')).not.toBeNull();
  });

  it('draws onto a 2D context when available', () => {
    const calls: string[] = [];
    const ctx = new Proxy({} as Record<string, unknown>, {
      get(target, p: string) {
        if (p in target) return target[p];
        return (...args: unknown[]) => calls.push(`${p}(${args.length})`);
      },
      set(target, p: string, v) {
        target[p] = v;
        return true;
      },
    });
    const spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    const root = document.createElement('div');
    mountTimingChart(root, [-20, -5, 0, 5, 30], { showStats: false });
    expect(spy).toHaveBeenCalled();
    expect(calls.filter((c) => c.startsWith('fillRect')).length).toBeGreaterThan(3);
    expect(calls.some((c) => c.startsWith('fillText'))).toBe(true);
    expect(root.querySelector('.bp-rec-timing-stats')).toBeNull();
  });

  it('timing text follows the locale (and live-updates)', () => {
    const root = document.createElement('div');
    const chart = mountTimingChart(root, Array(30).fill(-15));
    expect(describeOffsetHint(chart.stats)).toMatch(/early.*lowering.*15 ms/);
    setLocale('ko', { persist: false });
    expect(root.querySelector('.bp-rec-timing-stats')?.textContent).toContain('30타');
    expect(root.querySelector('.bp-rec-timing-hint')?.textContent).toContain('15 ms 내려');
    expect(describeTiming(analyzeTiming([]))).toBe('타이밍 데이터 없음');
    chart();
  });

  it('mountBestBadge: empty, record, FC, new best, custom label', () => {
    const root = document.createElement('div');
    const off = mountBestBadge(root, null);
    expect(root.textContent).toBe('NO RECORD');
    off();
    expect(root.children).toHaveLength(0);

    const rec = sanitizeRecord('a', {
      playCount: 1, bestScore: 987654, bestAccuracy: 98.123, bestRank: 'S', fullCombo: true, lastPlayed: 1,
    })!;
    mountBestBadge(root, rec, { isNewBest: true, showPlays: true });
    const b = root.querySelector('.bp-rec-badge')!;
    expect(b.classList.contains('bp-rec-badge-new')).toBe(true);
    expect(b.textContent).toBe('BEST987,65498.12%SFC×1NEW!');
    expect(b.getAttribute('aria-label')).toBe('New personal best: 987,654 points, 98.12 percent, rank S, full combo, plays: 1');
    root.replaceChildren();

    mountBestBadge(root, { ...rec, fullCombo: false }, { label: 'AI BEST' });
    expect(root.querySelector('.bp-rec-badge-fc')).toBeNull();
    expect(root.querySelector('.bp-rec-badge')!.getAttribute('aria-label')).toMatch(/^AI BEST: /);
    root.replaceChildren();

    setLocale('ko', { persist: false });
    mountBestBadge(root, null);
    expect(root.textContent).toBe('기록 없음');
  });
});
