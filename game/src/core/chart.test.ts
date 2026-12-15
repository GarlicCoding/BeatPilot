import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHART_RULES,
  ChartError,
  chartDurationMs,
  chartTotalJudgments,
  listBuiltinCharts,
  loadChart,
  parseChart,
  resolveChartUrl,
} from './chart';
// JSON imports are fine in tests; production code inlines constants (see CHART_RULES).
import rulesJson from '../../../spec/rules.json';
import schemaJson from '../../../spec/chart.schema.json';

function validChart(): any {
  return {
    version: 1,
    meta: {
      id: 'neon-drive',
      title: 'Neon Drive',
      artist: 'BeatPilot Synth',
      bpm: 128,
      offsetMs: 0,
      level: 5,
      lengthMs: 60000,
      audio: { type: 'synth', seed: 7, style: 'electro' },
    },
    notes: [
      { t: 1875, lane: 0, type: 'tap' },
      { t: 2343, lane: 2, type: 'hold', dur: 468 },
    ],
  };
}

function expectError(json: unknown, match: RegExp | string, path?: string): ChartError {
  let err: unknown;
  try {
    parseChart(json);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ChartError);
  expect((err as Error).message).toMatch(match);
  if (path !== undefined) expect((err as ChartError).path).toBe(path);
  return err as ChartError;
}

describe('CHART_RULES', () => {
  it('mirrors spec/rules.json', () => {
    const rules = rulesJson;
    expect(CHART_RULES.lanes).toBe(rules.lanes);
    expect(CHART_RULES.minHoldDur).toBe(rules.minHoldDur);
    expect(CHART_RULES.laneGapMs).toBe(rules.laneGapMs);
  });
});

describe('parseChart — valid input', () => {
  it('accepts the SPEC example', () => {
    const c = parseChart(validChart());
    expect(c.version).toBe(1);
    expect(c.meta.title).toBe('Neon Drive');
    expect(c.notes).toEqual([
      { t: 1875, lane: 0, type: 'tap' },
      { t: 2343, lane: 2, type: 'hold', dur: 468 },
    ]);
  });

  it('accepts file audio', () => {
    const j = validChart();
    j.meta.audio = { type: 'file', src: 'audio/song.ogg' };
    expect(parseChart(j).meta.audio).toEqual({ type: 'file', src: 'audio/song.ogg' });
  });

  it('drops unknown fields and tap dur:0', () => {
    const j = validChart();
    j.extra = 1;
    j.meta.extra = 2;
    j.notes[0] = { t: 1875, lane: 0, type: 'tap', dur: 0, color: 'red' };
    const c = parseChart(j) as any;
    expect(c.extra).toBeUndefined();
    expect(c.meta.extra).toBeUndefined();
    expect(c.notes[0]).toEqual({ t: 1875, lane: 0, type: 'tap' });
  });

  it('allows chords (same t, different lanes, sorted by lane)', () => {
    const j = validChart();
    j.notes = [
      { t: 1000, lane: 0, type: 'tap' },
      { t: 1000, lane: 3, type: 'tap' },
    ];
    expect(parseChart(j).notes).toHaveLength(2);
  });

  it('allows a same-lane note just past the gap', () => {
    const j = validChart();
    j.notes = [
      { t: 1000, lane: 1, type: 'hold', dur: 100 },
      { t: 1161, lane: 1, type: 'tap' },
    ];
    expect(parseChart(j).notes).toHaveLength(2);
  });

  it('autoSort sorts by t then lane', () => {
    const j = validChart();
    j.notes = [
      { t: 2000, lane: 1, type: 'tap' },
      { t: 1000, lane: 3, type: 'tap' },
      { t: 1000, lane: 0, type: 'tap' },
    ];
    const c = parseChart(j, { autoSort: true });
    expect(c.notes.map((n) => [n.t, n.lane])).toEqual([
      [1000, 0],
      [1000, 3],
      [2000, 1],
    ]);
  });
});

describe('parseChart — errors', () => {
  it('rejects non-objects and bad version', () => {
    expectError(null, /expected an object/, '(root)');
    expectError([], /expected an object, got array/);
    const j = validChart();
    j.version = 2;
    expectError(j, /unsupported chart version/, 'version');
  });

  it('validates meta fields', () => {
    const cases: [(j: any) => void, RegExp, string][] = [
      [(j) => delete j.meta, /expected an object/, 'meta'],
      [(j) => (j.meta.id = 'Neon Drive'), /lowercase slug/, 'meta.id'],
      [(j) => (j.meta.title = ''), /must not be empty/, 'meta.title'],
      [(j) => (j.meta.artist = 5), /expected a string/, 'meta.artist'],
      [(j) => (j.meta.bpm = 0), /must be > 0/, 'meta.bpm'],
      [(j) => (j.meta.bpm = NaN), /finite number/, 'meta.bpm'],
      [(j) => (j.meta.offsetMs = '0'), /finite number/, 'meta.offsetMs'],
      [(j) => (j.meta.level = 5.5), /integer/, 'meta.level'],
      [(j) => (j.meta.level = 0), />= 1/, 'meta.level'],
      [(j) => (j.meta.lengthMs = 0), /must be > 0/, 'meta.lengthMs'],
      [(j) => (j.meta.audio = { type: 'mp3' }), /"synth" or "file"/, 'meta.audio.type'],
      [(j) => (j.meta.audio = { type: 'synth', seed: 1.5, style: 'x' }), /integer/, 'meta.audio.seed'],
      [(j) => (j.meta.audio = { type: 'file' }), /expected a string/, 'meta.audio.src'],
    ];
    for (const [mutate, re, path] of cases) {
      const j = validChart();
      mutate(j);
      expectError(j, re, path);
    }
  });

  it('validates notes', () => {
    const cases: [any, RegExp, string][] = [
      [{ t: -1, lane: 0, type: 'tap' }, />= 0/, 'notes[0].t'],
      [{ t: 1.5, lane: 0, type: 'tap' }, /integer/, 'notes[0].t'],
      [{ t: 10, lane: 4, type: 'tap' }, /<= 3/, 'notes[0].lane'],
      [{ t: 10, lane: 0, type: 'slide' }, /"tap" or "hold"/, 'notes[0].type'],
      [{ t: 10, lane: 0, type: 'hold' }, /require "dur"/, 'notes[0].dur'],
      [{ t: 10, lane: 0, type: 'hold', dur: 99 }, />= 100 ms, got 99/, 'notes[0].dur'],
      [{ t: 10, lane: 0, type: 'tap', dur: 50 }, /must not have a duration/, 'notes[0].dur'],
      ['x', /expected an object/, 'notes[0]'],
    ];
    for (const [note, re, path] of cases) {
      const j = validChart();
      j.notes = [note];
      expectError(j, re, path);
    }
  });

  it('rejects missing or empty notes', () => {
    const j = validChart();
    j.notes = {};
    expectError(j, /expected an array/, 'notes');
    j.notes = [];
    expectError(j, /no notes/, 'notes');
  });

  it('rejects unsorted notes', () => {
    const j = validChart();
    j.notes = [
      { t: 2000, lane: 0, type: 'tap' },
      { t: 1000, lane: 1, type: 'tap' },
    ];
    expectError(j, /sorted by t then lane/, 'notes[1]');
    j.notes = [
      { t: 1000, lane: 2, type: 'tap' },
      { t: 1000, lane: 1, type: 'tap' },
    ];
    expectError(j, /sorted/, 'notes[1]');
  });

  it('rejects same-lane overlap within laneGapMs', () => {
    const j = validChart();
    j.notes = [
      { t: 1000, lane: 1, type: 'tap' },
      { t: 1060, lane: 1, type: 'tap' }, // must be > 1060
    ];
    expectError(j, /overlaps notes\[0\] in lane 1.*must be > 1060/, 'notes[1]');

    j.notes = [
      { t: 1000, lane: 1, type: 'hold', dur: 500 },
      { t: 1200, lane: 2, type: 'tap' },
      { t: 1500, lane: 1, type: 'tap' },
    ];
    expectError(j, /hold ending at 1500/, 'notes[2]');

    j.notes = [
      { t: 1000, lane: 1, type: 'tap' },
      { t: 1000, lane: 1, type: 'tap' },
    ];
    expectError(j, /overlaps/, 'notes[1]');
  });

  it('autoSort still detects overlaps', () => {
    const j = validChart();
    j.notes = [
      { t: 1030, lane: 0, type: 'tap' },
      { t: 1000, lane: 0, type: 'tap' },
    ];
    expect(() => parseChart(j, { autoSort: true })).toThrow(/overlaps/);
  });
});

describe('derived values', () => {
  it('counts judgments: taps + 2*holds', () => {
    expect(chartTotalJudgments(parseChart(validChart()))).toBe(3);
  });

  it('duration is lengthMs, or the last note end if later', () => {
    const j = validChart();
    expect(chartDurationMs(parseChart(j))).toBe(60000);
    j.meta.lengthMs = 2000;
    expect(chartDurationMs(parseChart(j))).toBe(2343 + 468);
  });
});

describe('loading', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubFetch(routes: Record<string, unknown>): ReturnType<typeof vi.fn> {
    const fn = vi.fn(async (url: string) => {
      if (!(url in routes)) return new Response('nope', { status: 404 });
      return new Response(JSON.stringify(routes[url]), { status: 200 });
    });
    vi.stubGlobal('fetch', fn);
    return fn;
  }

  it('resolveChartUrl joins relative paths only', () => {
    expect(resolveChartUrl('charts/a.json', '/BeatPilot/')).toBe('/BeatPilot/charts/a.json');
    expect(resolveChartUrl('./charts/a.json', '/BeatPilot')).toBe('/BeatPilot/charts/a.json');
    expect(resolveChartUrl('charts/a.json', './')).toBe('./charts/a.json');
    expect(resolveChartUrl('/x.json', '/B/')).toBe('/x.json');
    expect(resolveChartUrl('https://e.com/x.json', '/B/')).toBe('https://e.com/x.json');
  });

  it('loadChart fetches and validates', async () => {
    stubFetch({ 'c.json': validChart() });
    expect((await loadChart('c.json')).meta.id).toBe('neon-drive');
  });

  it('loadChart reports HTTP and validation errors with the URL', async () => {
    const bad = validChart();
    bad.notes[1].dur = 10;
    stubFetch({ 'bad.json': bad });
    await expect(loadChart('missing.json')).rejects.toThrow(/missing\.json: HTTP 404/);
    await expect(loadChart('bad.json')).rejects.toThrow(/bad\.json: notes\[1\]\.dur/);
  });

  it('loadChart reports invalid JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{oops', { status: 200 })));
    await expect(loadChart('x.json')).rejects.toThrow(/not valid JSON/);
  });

  it('listBuiltinCharts reads charts/index.json relative to base and sorts by level', async () => {
    const fn = stubFetch({
      '/BeatPilot/charts/index.json': [
        { id: 'b', title: 'B', level: 8, bpm: 150, url: 'charts/b.json' },
        { id: 'a', title: 'A', level: 2, bpm: 100, url: 'charts/a.json' },
      ],
    });
    const list = await listBuiltinCharts('/BeatPilot/');
    expect(fn).toHaveBeenCalledWith('/BeatPilot/charts/index.json');
    expect(list).toEqual([
      { id: 'a', title: 'A', level: 2, bpm: 100, url: '/BeatPilot/charts/a.json' },
      { id: 'b', title: 'B', level: 8, bpm: 150, url: '/BeatPilot/charts/b.json' },
    ]);
  });

  it('listBuiltinCharts defaults to the Vite BASE_URL', async () => {
    const fn = stubFetch({ '/charts/index.json': [] });
    await listBuiltinCharts();
    // Vitest sets BASE_URL to "/" by default.
    expect(fn).toHaveBeenCalledWith('/charts/index.json');
  });

  it('listBuiltinCharts validates entries', async () => {
    stubFetch({ './charts/index.json': [{ id: 'a', title: 'A', level: 'x', bpm: 1, url: 'a' }] });
    await expect(listBuiltinCharts('./')).rejects.toThrow(/index\[0\]\.level/);
  });
});

describe('spec/chart.schema.json', () => {
  it('is valid JSON and covers the chart fields', () => {
    const schema: any = schemaJson;
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(schema.required).toEqual(['version', 'meta', 'notes']);
    expect(schema.$defs.meta.required).toEqual(
      expect.arrayContaining(['id', 'title', 'artist', 'bpm', 'offsetMs', 'level', 'lengthMs', 'audio']),
    );
    expect(schema.$defs.note.then.properties.dur.minimum).toBe(CHART_RULES.minHoldDur);
  });
});
