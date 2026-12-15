import { afterEach, describe, expect, it, vi } from 'vitest';
import { startLoop } from './loop';

/** Manual frame scheduler: frames fire only when `flush(ts)` is called. */
function makeScheduler() {
  let nextId = 1;
  const pending = new Map<number, (ts: number) => void>();
  return {
    requestFrame: vi.fn((cb: (ts: number) => void) => {
      const id = nextId++;
      pending.set(id, cb);
      return id;
    }),
    cancelFrame: vi.fn((id: number) => {
      pending.delete(id);
    }),
    flush(ts: number) {
      const cbs = [...pending.values()];
      pending.clear();
      for (const cb of cbs) cb(ts);
    },
    get pendingCount() {
      return pending.size;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('startLoop', () => {
  it('passes dt between frames, 0 on the first frame', () => {
    const s = makeScheduler();
    const dts: number[] = [];
    startLoop((dt) => dts.push(dt), s);
    s.flush(1000);
    s.flush(1016);
    s.flush(1033);
    expect(dts).toEqual([0, 16, 17]);
  });

  it('clamps large gaps and negative steps', () => {
    const s = makeScheduler();
    const dts: number[] = [];
    startLoop((dt) => dts.push(dt), { ...s, maxDtMs: 50 });
    s.flush(0);
    s.flush(5000);
    s.flush(4990);
    expect(dts).toEqual([0, 50, 0]);
  });

  it('stop cancels the pending frame and is idempotent', () => {
    const s = makeScheduler();
    const fn = vi.fn();
    const stop = startLoop(fn, s);
    s.flush(0);
    stop();
    stop();
    expect(s.cancelFrame).toHaveBeenCalledTimes(1);
    expect(s.pendingCount).toBe(0);
    s.flush(16);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('can be stopped from inside the callback', () => {
    const s = makeScheduler();
    let calls = 0;
    const stop = startLoop(() => {
      calls++;
      if (calls === 2) stop();
    }, s);
    s.flush(0);
    s.flush(16);
    s.flush(32);
    expect(calls).toBe(2);
    expect(s.pendingCount).toBe(0);
  });

  it('keeps running if the callback throws', () => {
    const s = makeScheduler();
    let calls = 0;
    startLoop(() => {
      calls++;
      if (calls === 1) throw new Error('boom');
    }, s);
    expect(() => s.flush(0)).toThrow('boom');
    s.flush(16);
    expect(calls).toBe(2);
  });

  it('uses requestAnimationFrame by default', () => {
    const s = makeScheduler();
    vi.stubGlobal('requestAnimationFrame', s.requestFrame);
    vi.stubGlobal('cancelAnimationFrame', s.cancelFrame);
    const dts: number[] = [];
    const stop = startLoop((dt) => dts.push(dt));
    s.flush(100);
    s.flush(116);
    stop();
    expect(dts).toEqual([0, 16]);
    expect(s.cancelFrame).toHaveBeenCalled();
  });

  it('falls back to setTimeout when rAF is unavailable', () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', undefined);
    vi.stubGlobal('cancelAnimationFrame', undefined);
    const fn = vi.fn();
    const stop = startLoop(fn);
    vi.advanceTimersByTime(1000 / 60 + 1);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    const n = fn.mock.calls.length;
    expect(n).toBeGreaterThan(50);
    // dt is clamped and non-negative.
    for (const [dt] of fn.mock.calls) {
      expect(dt).toBeGreaterThanOrEqual(0);
      expect(dt).toBeLessThanOrEqual(100);
    }
    stop();
    vi.advanceTimersByTime(1000);
    expect(fn.mock.calls.length).toBe(n);
  });
});
