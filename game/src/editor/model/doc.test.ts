import { describe, expect, it } from 'vitest';
import { parseChart } from '../../core/chart';
import type { Chart } from '../../core/types';
import { chartFileName, chartToDoc, defaultMeta, docToChart, looseChart, noteEnd, serializeChart, slugify } from './doc';

const chart: Chart = {
  version: 1,
  meta: defaultMeta(),
  notes: [
    { t: 0, lane: 0, type: 'tap' },
    { t: 500, lane: 2, type: 'hold', dur: 250 },
    { t: 500, lane: 3, type: 'tap' },
  ],
};

describe('doc conversion', () => {
  it('chart -> doc -> chart round-trips', () => {
    let id = 1;
    const d = chartToDoc(chart, () => id++);
    expect(d.notes.map((n) => n.id)).toEqual([1, 2, 3]);
    expect(docToChart(d)).toEqual(chart);
  });

  it('docToChart sorts by (t, lane), strips ids and rounds times', () => {
    const c = docToChart({
      meta: defaultMeta(),
      notes: [
        { id: 9, t: 1000.4, lane: 1, type: 'tap' },
        { id: 1, t: 1000, lane: 0, type: 'hold', dur: 199.6 },
      ],
    });
    expect(c.notes).toEqual([
      { t: 1000, lane: 0, type: 'hold', dur: 200 },
      { t: 1000, lane: 1, type: 'tap' },
    ]);
  });

  it('meta is copied, not shared', () => {
    const d = chartToDoc(chart, () => 1);
    d.meta.title = 'x';
    if (d.meta.audio.type === 'synth') d.meta.audio.seed = 99;
    expect(chart.meta.title).toBe('Untitled');
    expect(chart.meta.audio).toEqual({ type: 'synth', seed: 1, style: 'electro' });
  });

  it('noteEnd', () => {
    expect(noteEnd({ t: 100, type: 'tap' })).toBe(100);
    expect(noteEnd({ t: 100, type: 'hold', dur: 300 })).toBe(400);
  });
});

describe('serializeChart', () => {
  it('produces parseable JSON with one note per line', () => {
    const text = serializeChart(chart);
    expect(parseChart(JSON.parse(text))).toEqual(chart);
    expect(text.split('\n').filter((l) => l.includes('"lane"'))).toHaveLength(3);
    expect(text.endsWith('\n')).toBe(true);
  });
});

describe('slugify / file names', () => {
  it('creates valid ids', () => {
    expect(slugify('Neon Drive!')).toBe('neon-drive');
    expect(slugify('  Café  Ünïcode ')).toBe('cafe-unicode');
    expect(slugify('***')).toBe('my-chart');
    expect(chartFileName({ ...defaultMeta(), id: 'abc' })).toBe('abc.json');
  });
});

describe('looseChart', () => {
  it('returns null for non-charts', () => {
    expect(looseChart(null)).toBeNull();
    expect(looseChart([1, 2])).toBeNull();
    expect(looseChart({ foo: 1 })).toBeNull();
  });

  it('fills defaults and drops unreadable notes', () => {
    const r = looseChart({
      meta: { title: 'T', bpm: -5, audio: { seed: 3.7 } },
      notes: [
        { t: 500, lane: 1 },
        { t: 100, lane: 0, type: 'hold', dur: 50 },
        { t: -1, lane: 0, type: 'tap' },
        { t: 10, lane: 7, type: 'tap' },
        { t: 10, lane: 1, type: 'slide' },
        'junk',
      ],
    })!;
    expect(r.dropped).toBe(4);
    expect(r.chart.meta.title).toBe('T');
    expect(r.chart.meta.bpm).toBe(120);
    expect(r.chart.meta.audio).toEqual({ type: 'synth', seed: 4, style: 'electro' });
    expect(r.chart.notes).toEqual([
      { t: 100, lane: 0, type: 'hold', dur: 50 },
      { t: 500, lane: 1, type: 'tap' },
    ]);
  });

  it('keeps file audio', () => {
    expect(looseChart({ meta: { audio: { type: 'file', src: 'a.ogg' } }, notes: [] })!.chart.meta.audio)
      .toEqual({ type: 'file', src: 'a.ogg' });
  });
});
