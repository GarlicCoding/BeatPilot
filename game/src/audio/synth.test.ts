import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chart, Note } from '../core/types';
import { LATE_TOLERANCE_S, LOOKAHEAD_S, playHitSound, SynthSong, TICK_MS } from './synth';

// ---------------------------------------------------------------------------------------------
// Minimal AudioContext mock: records every created source with its start/stop times.
// ---------------------------------------------------------------------------------------------

class MockParam {
  value = 0;
  calls: [string, number, number][] = [];
  setValueAtTime(v: number, t: number) { this.calls.push(['set', v, t]); this.value = v; return this; }
  linearRampToValueAtTime(v: number, t: number) { this.calls.push(['lin', v, t]); return this; }
  exponentialRampToValueAtTime(v: number, t: number) {
    if (v <= 0) throw new RangeError('exponential ramp to non-positive value');
    this.calls.push(['exp', v, t]);
    return this;
  }
  setTargetAtTime(v: number, t: number) { this.calls.push(['target', v, t]); return this; }
  cancelScheduledValues(t: number) { this.calls.push(['cancel', 0, t]); return this; }
}

class MockNode {
  connections: unknown[] = [];
  disconnected = false;
  constructor(readonly kind: string) {}
  connect<T>(n: T): T { this.connections.push(n); return n; }
  disconnect() { this.disconnected = true; }
}

class MockSource extends MockNode {
  startAt: number | null = null;
  stopAt: number | null = null;
  type = 'sine';
  buffer: unknown = null;
  frequency = new MockParam();
  detune = new MockParam();
  onended: ((e: Event) => void) | null = null;
  start(t = 0) {
    if (this.startAt !== null) throw new Error('start twice');
    this.startAt = t;
  }
  stop(t = 0) { this.stopAt = t; }
  /** Simulate the browser firing `ended`. */
  end() { this.onended?.(new Event('ended')); }
}

class MockCtx {
  currentTime = 0;
  sampleRate = 8000;
  destination = new MockNode('destination');
  sources: MockSource[] = [];
  gains: (MockNode & { gain: MockParam })[] = [];
  createOscillator() { const s = new MockSource('osc'); this.sources.push(s); return s; }
  createBufferSource() { const s = new MockSource('buffer'); this.sources.push(s); return s; }
  createGain() { const g = Object.assign(new MockNode('gain'), { gain: new MockParam() }); this.gains.push(g); return g; }
  createBiquadFilter() { return Object.assign(new MockNode('filter'), { type: 'lowpass', frequency: new MockParam(), Q: new MockParam() }); }
  createDynamicsCompressor() {
    return Object.assign(new MockNode('comp'), {
      threshold: new MockParam(), knee: new MockParam(), ratio: new MockParam(),
      attack: new MockParam(), release: new MockParam(),
    });
  }
  createBuffer(_ch: number, len: number) { const d = new Float32Array(len); return { getChannelData: () => d }; }
}

const asCtx = (m: MockCtx) => m as unknown as AudioContext;

function chart(notes: Note[] = [], lengthMs = 8000, bpm = 120): Chart {
  return {
    version: 1,
    meta: {
      id: 't', title: 'T', artist: 'a', bpm, offsetMs: 0, level: 1, lengthMs,
      audio: { type: 'synth', seed: 11, style: 'electro' },
    },
    notes,
  };
}

/** Advance ctx time and fake timers together (the scheduler reads ctx.currentTime each tick). */
function advance(ctx: MockCtx, ms: number) {
  const steps = Math.ceil(ms / TICK_MS);
  for (let i = 0; i < steps; i++) {
    ctx.currentTime += TICK_MS / 1000;
    vi.advanceTimersByTime(TICK_MS);
  }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('SynthSong scheduler', () => {
  it('builds a master bus (compressor → gain → destination) once', () => {
    const ctx = new MockCtx();
    const song = new SynthSong(asCtx(ctx), chart());
    expect(ctx.gains[0].gain.value).toBeCloseTo(0.8);
    expect(ctx.gains[0].connections).toContain(ctx.destination);
    expect(song.playing).toBe(false);
    expect(ctx.sources).toHaveLength(0); // nothing created before start
  });

  it('only schedules events inside the lookahead window', () => {
    const ctx = new MockCtx();
    const song = new SynthSong(asCtx(ctx), chart([], 600000), {});
    song.start(0.1);
    const horizon = LOOKAHEAD_S + 1e-9;
    expect(ctx.sources.length).toBeGreaterThan(0);
    for (const s of ctx.sources) expect(s.startAt!).toBeLessThan(horizon);
    // A 10-minute song must not allocate its ~2400 drum hits up front.
    expect(ctx.sources.length).toBeLessThan(10);
    song.stop();
  });

  it('schedules each event exactly once, at its exact ctx time, as time advances', () => {
    const ctx = new MockCtx();
    const notes: Note[] = [{ t: 1000, lane: 2, type: 'tap' }];
    const song = new SynthSong(asCtx(ctx), chart(notes, 4000));
    const start = 0.5;
    song.start(start);
    advance(ctx, 5000);
    const expected = song.events.map((e) => start + e.t / 1000).sort((a, b) => a - b);
    // Each kick/hat/pluck creates one source; bass creates one oscillator (no detune voices).
    const starts = ctx.sources.map((s) => s.startAt!).sort((a, b) => a - b);
    expect(starts).toHaveLength(expected.length);
    starts.forEach((s, i) => expect(s).toBeCloseTo(expected[i], 9));
    expect(song.playing).toBe(false); // finished scheduling → timer cleared
  });

  it('never has more than a window-worth of nodes alive when sources end', () => {
    const ctx = new MockCtx();
    const song = new SynthSong(asCtx(ctx), chart([], 60000, 180));
    song.start(0);
    let maxActive = 0;
    for (let i = 0; i < 400; i++) {
      advance(ctx, TICK_MS);
      for (const s of ctx.sources) if (s.stopAt !== null && s.stopAt <= ctx.currentTime && !s.disconnected) s.end();
      maxActive = Math.max(maxActive, song.activeSources);
    }
    expect(maxActive).toBeLessThan(20);
    song.stop();
  });

  it('starts mid-song: skips earlier events and resumes in-progress holds', () => {
    const ctx = new MockCtx();
    ctx.currentTime = 10;
    const notes: Note[] = [
      { t: 1000, lane: 0, type: 'hold', dur: 3000 },
      { t: 3100, lane: 1, type: 'tap' },
    ];
    const song = new SynthSong(asCtx(ctx), chart(notes, 6000));
    song.start(10, 3000); // song ms 3000 at ctx time 10
    // Nothing is scheduled before the requested start time.
    for (const s of ctx.sources) expect(s.startAt!).toBeGreaterThanOrEqual(10 - 1e-9);
    // Pad of the hold (1000..4000) is resumed: 3 chord tones × 2 detuned oscillators, stopping
    // around song ms 4000 (+release).
    const padOscs = ctx.sources.filter((s) => s.detune.calls.some((c) => c[1] !== 0));
    expect(padOscs).toHaveLength(6);
    for (const p of padOscs) {
      expect(p.startAt).toBeCloseTo(10);
      expect(p.stopAt!).toBeGreaterThan(11);
      expect(p.stopAt!).toBeLessThan(11.5);
    }
    // The pluck at 3100 lands at ctx 10.1 (inside the window).
    const songStartsAt = (ms: number) => 10 + (ms - 3000) / 1000;
    expect(ctx.sources.some((s) => Math.abs(s.startAt! - songStartsAt(3100)) < 1e-9)).toBe(true);
    song.stop();
  });

  it('drops events that are too late instead of bursting them', () => {
    const ctx = new MockCtx();
    const song = new SynthSong(asCtx(ctx), chart([], 4000));
    song.start(0);
    const before = ctx.sources.length;
    // Timer starved for 2 s: currentTime jumps without ticks.
    ctx.currentTime = 2;
    vi.advanceTimersByTime(TICK_MS);
    const late = ctx.sources.slice(before);
    for (const s of late) expect(s.startAt!).toBeGreaterThanOrEqual(2 - LATE_TOLERANCE_S);
    song.stop();
  });

  it('stop() halts scheduling and stops all active sources', () => {
    const ctx = new MockCtx();
    const song = new SynthSong(asCtx(ctx), chart([{ t: 100, lane: 0, type: 'hold', dur: 3000 }], 8000));
    song.start(0);
    advance(ctx, 200);
    expect(song.activeSources).toBeGreaterThan(0);
    song.stop();
    expect(song.playing).toBe(false);
    expect(song.activeSources).toBe(0);
    for (const s of ctx.sources) expect(s.stopAt!).toBeLessThanOrEqual(ctx.currentTime + 0.03 + 1e-9);
    const n = ctx.sources.length;
    advance(ctx, 1000);
    expect(ctx.sources.length).toBe(n);
  });

  it('can be restarted from another position', () => {
    const ctx = new MockCtx();
    const song = new SynthSong(asCtx(ctx), chart([], 8000));
    song.start(0);
    advance(ctx, 100);
    song.start(ctx.currentTime + 0.05, 5000);
    expect(song.playing).toBe(true);
    const newer = ctx.sources.filter((s) => s.startAt! >= ctx.currentTime + 0.05 - 1e-9);
    expect(newer.length).toBeGreaterThan(0);
    song.stop();
  });

  it('setVolume clamps and ramps the master gain', () => {
    const ctx = new MockCtx();
    const song = new SynthSong(asCtx(ctx), chart());
    song.setVolume(2);
    expect(ctx.gains[0].gain.calls.at(-1)).toEqual(['target', 1, 0]);
    song.setVolume(-1);
    expect(ctx.gains[0].gain.calls.at(-1)).toEqual(['target', 0, 0]);
  });
});

describe('playHitSound', () => {
  it('creates one short source per call routed to the destination', () => {
    const ctx = new MockCtx();
    ctx.currentTime = 3;
    playHitSound(asCtx(ctx), 1);
    expect(ctx.sources).toHaveLength(1);
    const s = ctx.sources[0];
    expect(s.startAt).toBe(3);
    expect(s.stopAt! - 3).toBeLessThan(0.1);
    expect(ctx.gains[0].connections).toContain(ctx.destination);
    s.end();
    expect(s.disconnected).toBe(true);
  });

  it('is silent at volume 0 and has distinct pitches for outer/inner lanes', () => {
    const ctx = new MockCtx();
    playHitSound(asCtx(ctx), 0, { volume: 0 });
    expect(ctx.sources).toHaveLength(0);
    playHitSound(asCtx(ctx), 0);
    playHitSound(asCtx(ctx), 1);
    expect(ctx.sources[0].frequency.calls[0][1]).not.toBe(ctx.sources[1].frequency.calls[0][1]);
  });
});
