// Integration tests for the app shell (I1): full songs run headless in jsdom with a ManualClock,
// a manually stepped frame loop, a no-op 2D canvas context and a fake AudioContext.
/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, type AppClock, type AppOptions, type SongInfo } from './app';
import { ManualClock } from './core/clock';
import { parseChart } from './core/chart';
import { JudgeEngine } from './core/judge';
import { autoplayReplay } from './ai';
import type { Chart, Replay } from './core/types';
import { _resetI18nForTests, getLocale, setLocale } from './i18n';

// Built-in charts straight from the repo (the same files copy-charts.mjs publishes).
const CHART_FILES = import.meta.glob('../../charts/*.json', { eager: true, import: 'default' });
const INDEX = CHART_FILES['../../charts/index.json'] as SongInfo[];
const loadChartFile = (url: string): Chart => {
  const json = CHART_FILES[`../../${url}`];
  if (!json) throw new Error(`chart not found: ${url}`);
  return parseChart(json);
};

/** Small hand-written chart (taps + holds + a chord) for fast keyboard tests. */
const MINI: Chart = parseChart({
  version: 1,
  meta: {
    id: 'mini', title: 'Mini', artist: 'Test', bpm: 120, offsetMs: 0, level: 1, lengthMs: 3000,
    audio: { type: 'synth', seed: 1, style: 'electro' },
  },
  notes: [
    { t: 500, lane: 0, type: 'tap' },
    { t: 1000, lane: 1, type: 'tap' },
    { t: 1000, lane: 2, type: 'tap' },
    { t: 1500, lane: 3, type: 'hold', dur: 500 },
    { t: 2200, lane: 0, type: 'tap' },
  ],
});

// ------------------------------------------------------------------ mocks

/** 2D context whose every method is a no-op and every property accepts writes. */
function fakeContext2D(): CanvasRenderingContext2D {
  const store: Record<string | symbol, unknown> = {};
  const noop = () => undefined;
  return new Proxy(store, {
    get(t, k) {
      if (k in t) return t[k];
      if (k === 'measureText') return (s: string) => ({ width: s.length * 7 });
      if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop: noop });
      if (k === 'getImageData') return () => ({ data: new Uint8ClampedArray(4) });
      return noop;
    },
    set(t, k, v) {
      t[k] = v;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

/** Minimal AudioContext: nodes are no-op proxies, currentTime is set by the test. */
class FakeAudioContext {
  currentTime = 0;
  sampleRate = 8000;
  state: AudioContextState = 'running';
  destination = makeNode();
  createBuffer(_ch: number, len: number) {
    const data = new Float32Array(len);
    return { getChannelData: () => data, length: len, duration: len / this.sampleRate };
  }
  resume() { this.state = 'running'; return Promise.resolve(); }
  suspend() { this.state = 'suspended'; return Promise.resolve(); }
  close() { this.state = 'closed'; return Promise.resolve(); }
}
function makeNode(): unknown {
  const param = () => new Proxy({ value: 0 }, {
    get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : () => param()),
  });
  const node: Record<string | symbol, unknown> = {};
  return new Proxy(node, {
    get(t, k) {
      if (k in t) return t[k];
      if (k === 'then') return undefined;
      if (k === 'connect') return (dst: unknown) => dst;
      if (['gain', 'frequency', 'detune', 'Q', 'playbackRate', 'pan', 'offset'].includes(String(k))) {
        return (t[k] = param());
      }
      return () => undefined;
    },
    set(t, k, v) { t[k] = v; return true; },
  });
}
const nodeFactory = { get: (_t: object, k: string | symbol) => (String(k).startsWith('create') ? () => makeNode() : undefined) };
Object.setPrototypeOf(FakeAudioContext.prototype, new Proxy({}, nodeFactory));

/** AppClock backed by a ManualClock; pause/resume freeze the manual time like GameClock. */
class TestClock implements AppClock {
  readonly manual = new ManualClock();
  running = false;
  offset = 0;
  now() { return this.manual.now() - this.offset; }
  start(at = 0) { this.manual.set(at); this.running = true; }
  pause() { this.running = false; }
  resume() { this.running = true; }
  setOffset(ms: number) { this.offset = ms; }
  advance(dt: number) { if (this.running) this.manual.advance(dt); }
}

interface Harness {
  app: App;
  root: HTMLElement;
  clock: TestClock;
  audio: FakeAudioContext;
  frames: () => number;
  /** Advance song time by dt and run one frame. */
  step: (dt?: number) => void;
  runUntil: (pred: () => boolean, maxMs?: number) => void;
  downloads: Replay[];
}

let current: App | null = null;

async function setup(extra: Partial<AppOptions> = {}, songs: SongInfo[] = INDEX): Promise<Harness> {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const clock = new TestClock();
  const audio = new FakeAudioContext();
  let frameFn: ((dt: number) => void) | null = null;
  let frames = 0;
  const downloads: Replay[] = [];
  const app = new App({
    root,
    createAudioContext: () => audio as unknown as AudioContext,
    createClock: () => clock,
    startLoop: (fn) => {
      frameFn = fn;
      return () => { if (frameFn === fn) frameFn = null; };
    },
    listCharts: async () => songs,
    loadChart: async (url) => (url === 'mini.json' ? MINI : loadChartFile(url)),
    settingsStorage: null,
    recordStorage: null,
    downloadReplay: (r) => downloads.push(r),
    leadInMs: 1000,
    endPaddingMs: 500,
    ...extra,
  });
  current = app;
  await app.init();
  const step = (dt = 1000 / 60) => {
    clock.advance(dt);
    audio.currentTime += dt / 1000;
    frames++;
    frameFn?.(dt);
  };
  const runUntil = (pred: () => boolean, maxMs = 200_000) => {
    for (let t = 0; t < maxMs && !pred(); t += 1000 / 60) step();
  };
  return { app, root, clock, audio, frames: () => frames, step, runUntil, downloads };
}

const MINI_SONGS: SongInfo[] = [{ id: 'mini', title: 'Mini', level: 1, bpm: 120, url: 'mini.json' }, ...INDEX];

beforeEach(() => {
  _resetI18nForTests();
  setLocale('en', { persist: false });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    (() => fakeContext2D()) as unknown as HTMLCanvasElement['getContext'],
  );
});

afterEach(() => {
  current?.destroy();
  current = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

// ------------------------------------------------------------------ tests

describe('App: title screen', () => {
  it('loads the song list and renders a card per song', async () => {
    const h = await setup();
    expect(h.app.state).toBe('title');
    expect(h.root.querySelectorAll('[data-action="play"]').length).toBe(INDEX.length);
    expect(h.root.querySelectorAll('[data-action="watch"]').length).toBe(INDEX.length);
  });

  it('shows an error screen when the song list fails to load', async () => {
    const h = await setup({ listCharts: () => Promise.reject(new Error('offline')) });
    expect(h.app.state).toBe('error');
    expect(h.root.textContent).toContain('offline');
  });
});

describe('App: watch mode (AI autoplay)', () => {
  it.each(INDEX.map((s) => [s.id] as const))(
    'autoplays %s to a perfect 1,000,000 via the real UI flow',
    async (id) => {
      const h = await setup();
      const card = h.root.querySelector(`[data-id="${id}"]`)!;
      card.querySelector<HTMLButtonElement>('[data-action="watch"]')!.click();
      await vi.waitFor(() => expect(h.app.state).toBe('countdown'));

      h.runUntil(() => h.app.state === 'result');
      expect(h.app.state).toBe('result');
      const r = h.app.lastResult!;
      const chart = loadChartFile(INDEX.find((s) => s.id === id)!.url);
      expect(r.score.score).toBe(1_000_000);
      expect(r.score.accuracy).toBe(100);
      expect(r.score.counts.PERFECT).toBe(r.score.total);
      expect(r.score.total).toBe(chart.notes.reduce((n, x) => n + (x.type === 'hold' ? 2 : 1), 0));
      expect(r.score.maxCombo).toBe(r.score.total);
      expect(r.rank).toBe('S');
      expect(r.fullCombo).toBe(true);
      expect(r.player).toBe('autoplay');
      expect(h.root.textContent).toContain('1,000,000');
    },
    30_000,
  );

  it('watches a loaded humanized replay and matches a direct JudgeEngine run', async () => {
    const h = await setup();
    const chart = loadChartFile(INDEX[2].url);
    const replay = autoplayReplay(chart, { humanize: 25, seed: 3 });

    // Reference: feed the same events straight into the engine.
    const ref = new JudgeEngine(chart);
    for (const ev of replay.events) { ref.update(ev.t); ref.input(ev); }
    ref.update(1e9);

    await h.app.loadReplayFile(new Blob([JSON.stringify(replay)]));
    expect(h.app.state).toBe('countdown');
    h.runUntil(() => h.app.state === 'result');
    expect(h.app.lastResult!.score).toEqual(ref.score);
    expect(h.app.lastResult!.score.score).toBeLessThan(1_000_000);

    // Download hands back exactly the watched replay.
    const btn = [...h.root.querySelectorAll('button')].find((b) => /download/i.test(b.textContent ?? ''));
    btn!.click();
    expect(h.downloads.at(-1)?.events).toEqual(replay.events);
  }, 30_000);

  it('rejects an invalid replay or one for an unknown chart', async () => {
    const h = await setup();
    await h.app.loadReplay('{nope');
    expect(h.app.state).toBe('title');
    expect(h.root.querySelector('.bp-app-status')!.textContent).toMatch(/Invalid replay/);
    await h.app.loadReplay({ chartId: 'does-not-exist', player: 'rl', events: [] });
    expect(h.root.querySelector('.bp-app-status')!.textContent).toMatch(/unknown chart/);
  });
});

describe('App: play mode (keyboard)', () => {
  const key = (type: 'keydown' | 'keyup', code: string) =>
    window.dispatchEvent(new KeyboardEvent(type, { code, bubbles: true }));

  /** Play MINI perfectly by pressing keys at exact song times. */
  function playMini(h: Harness) {
    const keys = ['KeyD', 'KeyF', 'KeyJ', 'KeyK'];
    const evs = autoplayReplay(MINI).events;
    let i = 0;
    h.runUntil(() => {
      while (i < evs.length && evs[i].t <= h.clock.now()) {
        const ev = evs[i++];
        // Snap the clock to the event time so the keyboard timestamp is exact.
        h.clock.manual.set(ev.t);
        key(ev.down ? 'keydown' : 'keyup', keys[ev.lane]);
      }
      return h.app.state === 'result';
    }, 20_000);
  }

  it('records keyboard play, scores it, offers the replay for download, and retries', async () => {
    const h = await setup({}, MINI_SONGS);
    await h.app.startSong('mini', 'play');
    expect(h.app.state).toBe('countdown');
    playMini(h);
    const r = h.app.lastResult!;
    expect(r.player).toBe('human');
    expect(r.score.counts.MISS).toBe(0);
    expect(r.score.judged).toBe(r.score.total);
    expect(r.score.score).toBeGreaterThan(900_000);
    expect(r.replay.events.length).toBe(autoplayReplay(MINI).events.length);

    const download = [...h.root.querySelectorAll('button')].find((b) => /download/i.test(b.textContent ?? ''))!;
    download.click();
    expect(h.downloads[0].chartId).toBe('mini');
    expect(h.downloads[0].player).toBe('human');

    // The recorded replay reproduces the same score when watched.
    await h.app.loadReplay(h.downloads[0]);
    h.runUntil(() => h.app.state === 'result');
    expect(h.app.lastResult!.score).toEqual(r.score);

    // Retry restarts the same song.
    [...h.root.querySelectorAll('button')].find((b) => /retry/i.test(b.textContent ?? ''))!.click();
    expect(h.app.state).toBe('countdown');
  });

  it('a song with no input ends with every judgment a MISS', async () => {
    const h = await setup({}, MINI_SONGS);
    await h.app.startSong('mini', 'play');
    h.runUntil(() => h.app.state === 'result');
    const r = h.app.lastResult!;
    expect(r.score.counts.MISS).toBe(r.score.total);
    expect(r.score.score).toBe(0);
    expect(r.rank).toBe('D');
  });

  it('clamps a latency-corrected input stamped before the last update (review C1): live == replay', async () => {
    const h = await setup({}, MINI_SONGS);
    await h.app.startSong('mini', 'play');
    // Run frames past the lane-0 note at t=500: the frame at ~620 auto-misses it (> 500 + 110).
    h.runUntil(() => h.clock.now() >= 620);
    const lastUpdate = h.clock.now();
    expect(h.app.engine!.score.counts.MISS).toBe(1);

    // A key press whose OS timestamp is 80 ms old: KeyboardInput stamps it at ~540, i.e. inside
    // the GOOD window of the already-missed note. It must be clamped to the last update time.
    const ev = new KeyboardEvent('keydown', { code: 'KeyD', bubbles: true });
    Object.defineProperty(ev, 'timeStamp', { value: performance.now() - 80 });
    window.dispatchEvent(ev);
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyD', bubbles: true }));
    h.step();
    expect(h.app.engine!.score.counts.MISS).toBe(1); // a ghost tap, not a late hit

    h.runUntil(() => h.app.state === 'result');
    const live = h.app.lastResult!;
    const recorded = live.replay.events;
    expect(recorded[0].t).toBeGreaterThanOrEqual(lastUpdate);
    // Strictly increasing, so sorting the replay cannot reorder events.
    for (let i = 1; i < recorded.length; i++) expect(recorded[i].t).toBeGreaterThan(recorded[i - 1].t);

    // Watching the recorded replay reproduces the live score exactly.
    await h.app.loadReplay(live.replay);
    h.runUntil(() => h.app.state === 'result');
    expect(h.app.lastResult!.score).toEqual(live.score);
  });

  it('applies settings.offsetMs through the clock', async () => {
    const storage = new Map<string, string>();
    const st = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) };
    st.setItem('beatpilot.settings.v1', JSON.stringify({ speed: 0.6, offsetMs: 40, keys: ['KeyD', 'KeyF', 'KeyJ', 'KeyK'], volume: 0.5 }));
    const h = await setup({ settingsStorage: st }, MINI_SONGS);
    await h.app.startSong('mini', 'play');
    expect(h.clock.offset).toBe(40);
    expect(h.app.engine).not.toBeNull();
  });
});

describe('App: pause / resume', () => {
  it('Escape pauses (time frozen, overlay shown) and resumes; Quit returns to the title', async () => {
    const h = await setup({}, MINI_SONGS);
    await h.app.startSong('mini', 'watch');
    h.runUntil(() => h.clock.now() > 600);
    expect(h.app.state).toBe('playing');

    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape' }));
    expect(h.app.state).toBe('paused');
    const frozen = h.clock.now();
    for (let i = 0; i < 30; i++) h.step();
    expect(h.clock.now()).toBe(frozen);
    expect(h.root.querySelector('.bp-pause')).not.toBeNull();

    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape' }));
    expect(h.app.state).toBe('playing');
    expect(h.root.querySelector('.bp-pause')).toBeNull();
    h.runUntil(() => h.app.state === 'result');
    expect(h.app.lastResult!.score.score).toBe(1_000_000);

    await h.app.startSong('mini', 'watch');
    h.app.pause();
    h.root.querySelector<HTMLButtonElement>('[data-action="quit"]')!.click();
    expect(h.app.state).toBe('title');
  });

  it('pauses when the tab becomes hidden', async () => {
    const h = await setup({}, MINI_SONGS);
    await h.app.startSong('mini', 'watch');
    h.step();
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(h.app.state).toBe('paused');
    spy.mockRestore();
  });
});

describe('App: settings screen', () => {
  it('opens from the title screen and returns on save', async () => {
    const h = await setup();
    h.root.querySelector<HTMLButtonElement>('[data-action="settings"]')!.click();
    expect(h.app.state).toBe('settings');
    const save = [...h.root.querySelectorAll('button')].find((b) => /save/i.test(b.textContent ?? ''))!;
    save.click();
    expect(h.app.state).toBe('title');
  });
});

describe('App: personal records', () => {
  it('stores the best per player, shows a badge on the result screen and the song card', async () => {
    const h = await setup({}, MINI_SONGS);
    await h.app.startSong('mini', 'watch');
    h.runUntil(() => h.app.state === 'result');
    expect(h.app.records.get('mini', 'autoplay')?.bestScore).toBe(1_000_000);
    expect(h.app.records.get('mini')).toBeNull(); // AI never fills the human bucket
    expect(h.root.querySelector('.bp-result')!.textContent).toMatch(/AI BEST/);

    h.root.querySelector<HTMLButtonElement>('[data-action="back"]')!.click();
    expect(h.app.state).toBe('title');
    const card = h.root.querySelector<HTMLElement>('.bp-card[data-id="mini"]')!;
    expect(card.textContent).toMatch(/AI BEST/);
    expect(card.textContent).toMatch(/1,000,000/);
  });

  it('does not record a replay loaded from a file', async () => {
    const h = await setup({}, MINI_SONGS);
    await h.app.loadReplay({ ...autoplayReplay(MINI), player: 'rl' });
    h.runUntil(() => h.app.state === 'result');
    expect(h.app.lastResult!.player).toBe('rl');
    expect(h.app.records.get('mini', 'rl')).toBeNull();
  });
});

describe('App: language', () => {
  it('EN/KO toggle in the header re-renders the title screen and pause menu', async () => {
    const h = await setup({}, MINI_SONGS);
    const ko = h.root.querySelector<HTMLButtonElement>('.bp-locale-btn[data-locale="ko"]')!;
    expect(ko.getAttribute('aria-pressed')).toBe('false');
    ko.click();
    expect(getLocale()).toBe('ko');
    expect(h.app.state).toBe('title');
    expect(h.root.querySelector('.bp-locale-btn[data-locale="ko"]')!.getAttribute('aria-pressed')).toBe('true');
    expect(h.root.querySelector('[data-action="play"]')!.textContent).not.toBe('Play');
    expect(h.root.querySelector<HTMLAnchorElement>('a.bp-editor-link')!.getAttribute('href')).toBe('./editor.html');

    await h.app.startSong('mini', 'watch');
    h.app.pause();
    const resumeKo = h.root.querySelector('[data-action="resume"]')!.textContent;
    setLocale('en', { persist: false });
    expect(h.root.querySelector('[data-action="resume"]')!.textContent).toBe('Resume');
    expect(resumeKo).not.toBe('Resume');
  });
});

describe('App: apply suggested offset', () => {
  /** 24 single taps, 250 ms apart, cycling through the lanes. */
  const TAPS: Chart = parseChart({
    version: 1,
    meta: {
      id: 'taps', title: 'Taps', artist: 'Test', bpm: 120, offsetMs: 0, level: 1, lengthMs: 7000,
      audio: { type: 'synth', seed: 2, style: 'electro' },
    },
    notes: Array.from({ length: 24 }, (_, i) => ({ t: 500 + 250 * i, lane: i % 4, type: 'tap' })),
  });
  const TAP_SONGS: SongInfo[] = [{ id: 'taps', title: 'Taps', level: 1, bpm: 120, url: 'taps.json' }];
  const CODES = ['KeyD', 'KeyF', 'KeyJ', 'KeyK'];

  function memStorage() {
    const map = new Map<string, string>();
    return { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
  }

  /** Play every note `lateMs` (or more, frame-quantised) late with the keyboard. */
  async function playLate(h: Harness, lateMs: number): Promise<void> {
    await h.app.startSong('taps', 'play');
    for (const n of TAPS.notes) {
      h.runUntil(() => h.clock.now() >= n.t + lateMs);
      const code = CODES[n.lane];
      const down = new KeyboardEvent('keydown', { code, bubbles: true });
      Object.defineProperty(down, 'timeStamp', { value: performance.now() });
      window.dispatchEvent(down);
      window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true }));
      h.step();
    }
    h.runUntil(() => h.app.state === 'result');
  }

  it('offers the timing suggestion after a late human play and saves it to settings', async () => {
    const st = memStorage();
    const h = await setup(
      { settingsStorage: st, loadChart: async () => TAPS },
      TAP_SONGS,
    );
    await playLate(h, 30);
    expect(h.app.lastResult!.score.counts.MISS).toBe(0);
    const btn = h.root.querySelector<HTMLButtonElement>('[data-action="apply-offset"]')!;
    expect(btn).not.toBeNull();
    const m = /\(\+(\d+) ms\)/.exec(btn.textContent ?? '');
    expect(m).not.toBeNull();
    const adjust = Number(m![1]);
    expect(adjust).toBeGreaterThanOrEqual(30);
    expect(adjust).toBeLessThan(50);

    btn.click();
    expect(h.app.getSettings().offsetMs).toBe(adjust);
    expect(JSON.parse(st.map.get('beatpilot.settings.v1')!).offsetMs).toBe(adjust);
    expect(h.root.querySelector('.bp-offset-toast')!.textContent).toBe(`Input offset set to +${adjust} ms`);

    // A locale switch re-renders the result screen without offering it again.
    setLocale('ko', { persist: false });
    expect(h.root.querySelector('[data-action="apply-offset"]')).toBeNull();

    // The next play uses the new offset.
    await h.app.startSong('taps', 'play');
    expect(h.clock.offset).toBe(adjust);
  });

  it('clamps the new offset to SETTINGS_LIMITS', async () => {
    const st = memStorage();
    st.setItem('beatpilot.settings.v1', JSON.stringify({ speed: 0.6, offsetMs: 290, keys: CODES, volume: 0.5 }));
    const h = await setup({ settingsStorage: st, loadChart: async () => TAPS }, TAP_SONGS);
    await playLate(h, 30);
    h.root.querySelector<HTMLButtonElement>('[data-action="apply-offset"]')!.click();
    expect(h.app.getSettings().offsetMs).toBe(300);
    expect(h.root.querySelector('.bp-offset-toast')!.textContent).toBe('Input offset set to +300 ms');
  });

  it('is not offered for AI play', async () => {
    const h = await setup({ loadChart: async () => TAPS }, TAP_SONGS);
    await h.app.startSong('taps', 'watch');
    h.runUntil(() => h.app.state === 'result');
    expect(h.app.lastResult!.player).toBe('autoplay');
    expect(h.root.querySelector('[data-action="apply-offset"]')).toBeNull();
  });

  it('is not offered with fewer than 20 timed hits', async () => {
    const h = await setup({}, MINI_SONGS); // MINI has only 5 heads
    await h.app.startSong('mini', 'play');
    for (const n of MINI.notes) {
      h.runUntil(() => h.clock.now() >= n.t + 40);
      window.dispatchEvent(new KeyboardEvent('keydown', { code: CODES[n.lane], bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keyup', { code: CODES[n.lane], bubbles: true }));
    }
    h.runUntil(() => h.app.state === 'result');
    expect(h.app.lastResult!.player).toBe('human');
    expect(h.root.querySelector('[data-action="apply-offset"]')).toBeNull();
  });
});
