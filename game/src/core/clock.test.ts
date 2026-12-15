import { describe, expect, it } from 'vitest';
import { GameClock, ManualClock, SmoothedAudioTime, type AudioTimeSource } from './clock';

/** Controllable fake for performance.now and AudioContext.currentTime. */
function makeEnv() {
  let perf = 1000;
  const ctx: { currentTime: number; state: AudioContextState } = { currentTime: 5, state: 'running' };
  return {
    ctx: ctx as AudioTimeSource & { currentTime: number; state: AudioContextState },
    perfNow: () => perf,
    /** Advance wall clock and audio clock together by `ms`. */
    tick(ms: number) {
      perf += ms;
      ctx.currentTime += ms / 1000;
    },
    get perf() {
      return perf;
    },
    setPerf(v: number) {
      perf = v;
    },
  };
}

describe('GameClock without AudioContext (performance.now fallback)', () => {
  it('starts at 0 and follows wall time', () => {
    let t = 500;
    const clock = new GameClock(null, { perfNow: () => t });
    expect(clock.running).toBe(false);
    expect(clock.now()).toBe(0);
    clock.start();
    expect(clock.running).toBe(true);
    expect(clock.now()).toBe(0);
    t += 250;
    expect(clock.now()).toBe(250);
  });

  it('start(atSongMs) seeks', () => {
    let t = 0;
    const clock = new GameClock(null, { perfNow: () => t });
    clock.start(3000);
    t += 16;
    expect(clock.now()).toBe(3016);
  });

  it('restart resets the timeline', () => {
    let t = 0;
    const clock = new GameClock(null, { perfNow: () => t });
    clock.start();
    t += 1000;
    clock.start();
    expect(clock.now()).toBe(0);
  });

  it('pause freezes and resume continues without a jump', () => {
    let t = 0;
    const clock = new GameClock(null, { perfNow: () => t });
    clock.start();
    t += 400;
    clock.pause();
    expect(clock.running).toBe(false);
    t += 10_000;
    expect(clock.now()).toBe(400);
    clock.resume();
    expect(clock.now()).toBe(400);
    t += 100;
    expect(clock.now()).toBe(500);
  });

  it('pause/resume are idempotent', () => {
    let t = 0;
    const clock = new GameClock(null, { perfNow: () => t });
    clock.start();
    t += 100;
    clock.pause();
    t += 50;
    clock.pause();
    expect(clock.now()).toBe(100);
    clock.resume();
    t += 50;
    clock.resume(); // must not re-anchor
    expect(clock.now()).toBe(150);
  });

  it('offset shifts song time back, live and while paused', () => {
    let t = 0;
    const clock = new GameClock(null, { perfNow: () => t });
    clock.setOffset(30);
    expect(clock.getOffset()).toBe(30);
    expect(clock.now()).toBe(-30);
    clock.start();
    t += 100;
    expect(clock.now()).toBe(70);
    clock.setOffset(-20);
    expect(clock.now()).toBe(120);
    clock.pause();
    clock.setOffset(0);
    expect(clock.now()).toBe(100);
  });

  it('rejects non-finite offsets', () => {
    const clock = new GameClock(null);
    expect(() => clock.setOffset(NaN)).toThrow(RangeError);
    expect(() => clock.setOffset(Infinity)).toThrow(RangeError);
  });

  it('uses the real performance.now by default', () => {
    const clock = new GameClock(null);
    clock.start();
    const a = clock.now();
    expect(a).toBeGreaterThanOrEqual(0);
    expect(clock.now()).toBeGreaterThanOrEqual(a);
  });
});

describe('GameClock with AudioContext', () => {
  it('tracks AudioContext.currentTime', () => {
    const env = makeEnv();
    const clock = new GameClock(env.ctx, { perfNow: env.perfNow });
    clock.start();
    for (let i = 0; i < 100; i++) env.tick(10);
    expect(clock.now()).toBeCloseTo(1000, 6);
  });

  it('prefers audio time over wall time when they drift apart', () => {
    const env = makeEnv();
    const clock = new GameClock(env.ctx, { perfNow: env.perfNow });
    clock.start();
    // Audio runs 1% slow relative to wall clock (e.g. sample-rate mismatch).
    for (let i = 0; i < 1000; i++) {
      env.setPerf(env.perf + 10);
      env.ctx.currentTime += 0.0099;
      clock.now();
    }
    // 1000 * 9.9 ms = 9900 ms of audio; wall says 10000 ms. Must stay close to audio.
    expect(Math.abs(clock.now() - 9900)).toBeLessThan(15);
  });

  it('smooths coarse currentTime steps into a monotonic, near-linear timeline', () => {
    const env = makeEnv();
    const clock = new GameClock(env.ctx, { perfNow: env.perfNow });
    clock.start();
    // Audio clock updates only every ~21.3 ms (1024-sample buffers at 48 kHz); we sample every 1 ms.
    const quantum = 1024 / 48;
    let trueMs = 0;
    let lastPublished = 0;
    const samples: number[] = [];
    for (let i = 0; i < 2000; i++) {
      env.setPerf(env.perf + 1);
      trueMs += 1;
      if (trueMs - lastPublished >= quantum) {
        lastPublished += quantum;
        env.ctx.currentTime = 5 + lastPublished / 1000;
      }
      samples.push(clock.now());
    }
    // Monotonic.
    for (let i = 1; i < samples.length; i++) expect(samples[i]).toBeGreaterThanOrEqual(samples[i - 1]);
    // Close to true time (within one quantum) after settling.
    for (let i = 200; i < samples.length; i++) expect(Math.abs(samples[i] - (i + 1))).toBeLessThan(quantum);
    // Much smoother than the raw step function: per-ms increments stay near 1 ms.
    const steps = samples.slice(200).map((v, i, a) => (i === 0 ? 1 : v - a[i - 1]));
    expect(Math.max(...steps)).toBeLessThan(3);
  });

  it('snaps when audio jumps far away from the estimate', () => {
    const env = makeEnv();
    const clock = new GameClock(env.ctx, { perfNow: env.perfNow });
    clock.start();
    env.tick(100);
    expect(clock.now()).toBeCloseTo(100, 6);
    env.setPerf(env.perf + 10);
    env.ctx.currentTime += 0.5; // audio jumped 500 ms (device switch, etc.)
    expect(clock.now()).toBeCloseTo(600, 6);
  });

  it('does not extrapolate far past a stalled audio clock', () => {
    const env = makeEnv();
    const clock = new GameClock(env.ctx, { perfNow: env.perfNow, maxExtrapolationMs: 60 });
    clock.start();
    env.tick(100);
    clock.now();
    env.setPerf(env.perf + 1000); // audio stalls
    expect(clock.now()).toBeCloseTo(160, 6);
  });

  it('holds still while the context is suspended', () => {
    const env = makeEnv();
    const clock = new GameClock(env.ctx, { perfNow: env.perfNow });
    clock.start();
    env.tick(200);
    expect(clock.now()).toBeCloseTo(200, 6);
    env.ctx.state = 'suspended';
    env.setPerf(env.perf + 5000);
    expect(clock.now()).toBeCloseTo(200, 6);
    env.ctx.state = 'running';
    env.tick(50);
    expect(clock.now()).toBeCloseTo(250, 6);
  });

  it('pause/resume across an AudioContext suspend', () => {
    const env = makeEnv();
    const clock = new GameClock(env.ctx, { perfNow: env.perfNow });
    clock.start(1000);
    env.tick(300);
    clock.pause();
    env.ctx.state = 'suspended';
    env.setPerf(env.perf + 3000);
    expect(clock.now()).toBeCloseTo(1300, 6);
    env.ctx.state = 'running';
    clock.resume();
    expect(clock.now()).toBeCloseTo(1300, 6);
    env.tick(100);
    expect(clock.now()).toBeCloseTo(1400, 6);
  });

  it('applies offset on top of audio time', () => {
    const env = makeEnv();
    const clock = new GameClock(env.ctx, { perfNow: env.perfNow });
    clock.setOffset(25);
    clock.start();
    env.tick(100);
    expect(clock.now()).toBeCloseTo(75, 6);
  });

  it('validates smoothing', () => {
    const env = makeEnv();
    expect(() => new GameClock(env.ctx, { smoothing: 0 })).toThrow(RangeError);
    expect(() => new GameClock(env.ctx, { smoothing: 1.5 })).toThrow(RangeError);
  });
});

describe('SmoothedAudioTime', () => {
  it('never goes backwards even when audio reports a slightly earlier time', () => {
    const env = makeEnv();
    const s = new SmoothedAudioTime(env.ctx, env.perfNow, 0.5, 40, 60);
    env.setPerf(env.perf + 30);
    const a = s.read(); // extrapolated ~5030
    env.ctx.currentTime = 5.01; // audio says only 10 ms elapsed
    const b = s.read();
    expect(b).toBeGreaterThanOrEqual(a);
  });

  it('works for contexts without a state field', () => {
    let perf = 0;
    const ctx = { currentTime: 0 };
    const s = new SmoothedAudioTime(ctx, () => perf, 0.1, 40, 60);
    perf = 10;
    ctx.currentTime = 0.01;
    expect(s.read()).toBeCloseTo(10, 6);
  });
});

describe('ManualClock', () => {
  it('only moves when told to', () => {
    const c = new ManualClock();
    expect(c.now()).toBe(0);
    c.set(1234);
    expect(c.now()).toBe(1234);
    expect(c.advance(16)).toBe(1250);
    expect(c.now()).toBe(1250);
    expect(new ManualClock(-500).now()).toBe(-500);
  });
});
