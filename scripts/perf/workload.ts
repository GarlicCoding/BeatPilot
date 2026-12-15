/**
 * Deterministic synthetic workload shared by the TS and Python benches (scripts/perf/workload.py is a
 * line-by-line mirror; both produce the identical chart for the same (n, seed)).
 *
 * Constant density (~8 notes/s, 20 % holds), so a bigger chart is a LONGER song, not a denser one:
 * the number of events per frame stays constant and any growth in per-call cost is pure algorithm.
 */
import type { Chart, InputEvent, Lane, Note } from '../../game/src/core/types';

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeChart(n: number, seed = 1234): Chart {
  const rnd = mulberry32(seed);
  const free = [0, 0, 0, 0];
  const notes: Note[] = [];
  let t = 1000;
  for (let k = 0; k < n; k++) {
    t += 60 + Math.floor(rnd() * 130);
    const start = Math.floor(rnd() * 4);
    let lane = -1;
    for (let i = 0; i < 4; i++) {
      const l = (start + i) % 4;
      if (t > free[l]) {
        lane = l;
        break;
      }
    }
    if (lane < 0) {
      lane = free.indexOf(Math.min(...free));
      t = free[lane] + 1;
    }
    const isHold = rnd() < 0.2;
    const dur = isHold ? 100 + Math.floor(rnd() * 400) : 0;
    notes.push(isHold ? { t, lane: lane as Lane, type: 'hold', dur } : { t, lane: lane as Lane, type: 'tap' });
    free[lane] = t + dur + 60;
  }
  return {
    version: 1,
    meta: {
      id: `perf-${n}`, title: `perf ${n}`, artist: 'bench', bpm: 120, offsetMs: 0, level: 1,
      lengthMs: t + 1000, audio: { type: 'synth', seed, style: 'bench' },
    },
    notes,
  };
}

/** Perfect replay: press exactly on t; taps released 30 ms later, holds released at t + dur. */
export function perfectReplay(chart: Chart): InputEvent[] {
  const evs: InputEvent[] = [];
  for (const n of chart.notes) {
    evs.push({ t: n.t, lane: n.lane, down: true });
    evs.push({ t: n.type === 'hold' ? n.t + (n.dur ?? 0) : n.t + 30, lane: n.lane, down: false });
  }
  // Stable by time; release before press on equal time (different lanes, order irrelevant anyway).
  evs.sort((a, b) => a.t - b.t || Number(a.down) - Number(b.down) || a.lane - b.lane);
  return evs;
}

export function chartEnd(chart: Chart): number {
  let e = 0;
  for (const n of chart.notes) e = Math.max(e, n.t + (n.dur ?? 0));
  return e;
}

/** Order-sensitive 32-bit fingerprint of the notes (mirrored in workload.py) to prove TS/Py charts match. */
export function fingerprint(chart: Chart): number {
  let h = 2166136261;
  for (const n of chart.notes) h = (Math.imul(h, 31) + n.t * 4 + n.lane + (n.dur ?? 0) * 131) >>> 0;
  return h;
}

/**
 * Sloppy deterministic replay for the correctness check: every edge is shifted by an offset in
 * [-150, 150) ms, so the run mixes PERFECT/GREAT/GOOD hits, ghost taps, auto-misses, early hold
 * releases and hits after a hold's end. Per-lane press/release order is preserved.
 */
export function noisyReplay(chart: Chart, seed = 99): InputEvent[] {
  const rnd = mulberry32(seed);
  const evs: InputEvent[] = [];
  for (const n of chart.notes) {
    const d = Math.floor(rnd() * 300) - 150;
    const r = Math.floor(rnd() * 300) - 150;
    const end = n.type === 'hold' ? n.t + (n.dur ?? 0) : n.t + 30;
    const down = n.t + d;
    evs.push({ t: down, lane: n.lane, down: true });
    evs.push({ t: Math.max(down + 1, end + r), lane: n.lane, down: false });
  }
  evs.sort((a, b) => a.t - b.t || Number(a.down) - Number(b.down) || a.lane - b.lane);
  return evs;
}
