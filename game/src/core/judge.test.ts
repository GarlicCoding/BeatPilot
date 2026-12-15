import { describe, expect, it } from 'vitest';
import { JudgeEngine, judgeDelta } from './judge';
import { rules } from './rules';
import type { Chart, InputEvent, Judgment, JudgmentEvent, Lane, Note } from './types';

// ---- helpers -------------------------------------------------------------------------------------

function chart(notes: Note[]): Chart {
  return {
    version: 1,
    meta: {
      id: 'test', title: 'Test', artist: 'T', bpm: 120, offsetMs: 0, level: 1, lengthMs: 10000,
      audio: { type: 'synth', seed: 1, style: 'x' },
    },
    notes,
  };
}
const tap = (t: number, lane: Lane = 0): Note => ({ t, lane, type: 'tap' });
const hold = (t: number, dur: number, lane: Lane = 0): Note => ({ t, lane, type: 'hold', dur });
const down = (t: number, lane: Lane = 0): InputEvent => ({ t, lane, down: true });
const up = (t: number, lane: Lane = 0): InputEvent => ({ t, lane, down: false });

/** Compact event description: "idx:part:JUDGMENT@time". */
const fmt = (evs: JudgmentEvent[]) => evs.map((e) => `${e.noteIndex}:${e.part}:${e.judgment}@${e.time}`);

// ---- judgeDelta ----------------------------------------------------------------------------------

describe('judgeDelta', () => {
  it.each<[number, Judgment | null]>([
    [0, 'PERFECT'], [35, 'PERFECT'], [-35, 'PERFECT'], [35.5, 'GREAT'], [36, 'GREAT'],
    [70, 'GREAT'], [-70, 'GREAT'], [71, 'GOOD'], [110, 'GOOD'], [-110, 'GOOD'],
    [110.01, null], [111, null], [-111, null], [5000, null],
  ])('|%f| -> %s', (d, j) => {
    expect(judgeDelta(d)).toBe(j);
  });

  it('accepts custom rules', () => {
    const r = { ...rules, windows: { PERFECT: 10, GREAT: 20, GOOD: 30 } };
    expect(judgeDelta(15, r)).toBe('GREAT');
    expect(judgeDelta(31, r)).toBeNull();
  });
});

// ---- taps ----------------------------------------------------------------------------------------

describe('JudgeEngine taps', () => {
  it.each<[number, Judgment]>([
    [0, 'PERFECT'], [-35, 'PERFECT'], [35, 'PERFECT'], [-36, 'GREAT'], [70, 'GREAT'],
    [-71, 'GOOD'], [110, 'GOOD'], [-110, 'GOOD'],
  ])('press at delta %d -> %s', (d, j) => {
    const e = new JudgeEngine(chart([tap(1000)]));
    const evs = e.input(down(1000 + d));
    expect(evs).toEqual([{ time: 1000 + d, noteIndex: 0, lane: 0, part: 'head', judgment: j, delta: d }]);
    expect(e.notes[0].head).toBe(j);
    expect(e.notes[0].headDelta).toBe(d);
    expect(e.isFinished()).toBe(true);
  });

  it('press just outside the window early is a ghost tap (no penalty), note stays hittable', () => {
    const e = new JudgeEngine(chart([tap(1000)]));
    expect(e.input(down(889))).toEqual([]);
    expect(e.score.judged).toBe(0);
    expect(e.score.combo).toBe(0);
    expect(fmt(e.input(down(1000)))).toEqual(['0:head:PERFECT@1000']);
  });

  it('press just outside the window late: auto-miss first, then nothing to hit', () => {
    const e = new JudgeEngine(chart([tap(1000)]));
    expect(fmt(e.input(down(1111)))).toEqual(['0:head:MISS@1111']);
    expect(e.notes[0].headDelta).toBeNull();
  });

  it('ghost taps: no notes, wrong lane, after the last note', () => {
    const e = new JudgeEngine(chart([tap(1000, 1)]));
    expect(e.input(down(500, 0))).toEqual([]);
    expect(e.input(down(1000, 2))).toEqual([]);
    expect(e.input(down(1000, 1))).toHaveLength(1);
    expect(e.input(down(1001, 1))).toEqual([]);
    expect(e.score.counts).toEqual({ PERFECT: 1, GREAT: 0, GOOD: 0, MISS: 0 });
  });

  it('a note is judged only once', () => {
    const e = new JudgeEngine(chart([tap(1000)]));
    e.input(down(1000));
    expect(e.input(down(1010))).toEqual([]);
    expect(e.update(5000)).toEqual([]);
    expect(e.score.judged).toBe(1);
  });

  it('auto-miss is strict: now - t > 110', () => {
    const e = new JudgeEngine(chart([tap(1000)]));
    expect(e.update(1110)).toEqual([]);
    expect(e.update(1110.5)).toEqual([
      { time: 1110.5, noteIndex: 0, lane: 0, part: 'head', judgment: 'MISS', delta: null },
    ]);
    expect(e.isFinished()).toBe(true);
  });

  it('a press exactly at t+110 still hits even if update(t+110) ran first', () => {
    const e = new JudgeEngine(chart([tap(1000)]));
    e.update(1110);
    expect(fmt(e.input(down(1110)))).toEqual(['0:head:GOOD@1110']);
  });

  it('multiple notes in the window: the earliest unjudged head is taken', () => {
    const e = new JudgeEngine(chart([tap(1000), tap(1080)]));
    // press at 1040 is +40 from note 0 and -40 from note 1: note 0 wins (GREAT, not closest)
    expect(fmt(e.input(down(1040)))).toEqual(['0:head:GREAT@1040']);
    expect(fmt(e.input(down(1075)))).toEqual(['1:head:PERFECT@1075']);
  });

  it('an earlier note past its window is auto-missed before the later one is hit', () => {
    const e = new JudgeEngine(chart([tap(1000), tap(1150)]));
    const evs = e.input(down(1120));
    expect(fmt(evs)).toEqual(['0:head:MISS@1120', '1:head:PERFECT@1120']);
    expect(evs[1].delta).toBe(-30);
    // MISS was scored before the hit → combo 1
    expect(e.score.combo).toBe(1);
  });

  it('lanes are independent', () => {
    const e = new JudgeEngine(chart([tap(1000, 0), tap(1000, 1), tap(1000, 2), tap(1000, 3)]));
    expect(fmt(e.input(down(1000, 2)))).toEqual(['2:head:PERFECT@1000']);
    expect(fmt(e.input(down(1050, 0)))).toEqual(['0:head:GREAT@1050']);
    expect(fmt(e.update(2000))).toEqual(['1:head:MISS@2000', '3:head:MISS@2000']);
  });

  it('key-up for a tap lane / with no hold does nothing', () => {
    const e = new JudgeEngine(chart([tap(1000)]));
    expect(e.input(up(900))).toEqual([]);
    e.input(down(1000));
    expect(e.input(up(1050))).toEqual([]);
    expect(e.score.judged).toBe(1);
  });

  it('ignores input on a non-existent lane', () => {
    const e = new JudgeEngine(chart([tap(1000)]));
    expect(e.input({ t: 1000, lane: 7 as Lane, down: true })).toEqual([]);
  });
});

// ---- holds ---------------------------------------------------------------------------------------

describe('JudgeEngine holds', () => {
  it('head hit + held to the end -> tail PERFECT at t+dur', () => {
    const e = new JudgeEngine(chart([hold(1000, 500)]));
    expect(fmt(e.input(down(1020)))).toEqual(['0:head:PERFECT@1020']);
    expect(e.notes[0].holding).toBe(true);
    expect(e.isFinished()).toBe(false);
    expect(e.update(1499)).toEqual([]);
    expect(e.update(1600)).toEqual([
      { time: 1500, noteIndex: 0, lane: 0, part: 'tail', judgment: 'PERFECT', delta: null },
    ]);
    expect(e.notes[0].holding).toBe(false);
    expect(e.notes[0].tail).toBe('PERFECT');
    expect(e.isFinished()).toBe(true);
    // releasing afterwards is ignored
    expect(e.input(up(1700))).toEqual([]);
    expect(e.score.combo).toBe(2);
  });

  it('release exactly at t+dur-110 -> PERFECT at release time', () => {
    const e = new JudgeEngine(chart([hold(1000, 500)]));
    e.input(down(1000));
    expect(fmt(e.input(up(1390)))).toEqual(['0:tail:PERFECT@1390']);
  });

  it('release 1 ms earlier -> hold break (tail MISS)', () => {
    const e = new JudgeEngine(chart([hold(1000, 500)]));
    e.input(down(1000));
    expect(fmt(e.input(up(1389)))).toEqual(['0:tail:MISS@1389']);
    expect(e.notes[0].holding).toBe(false);
    expect(e.score.combo).toBe(0);
    expect(e.score.maxCombo).toBe(1);
    expect(e.update(3000)).toEqual([]);
  });

  it('release exactly at t+dur -> PERFECT at t+dur', () => {
    const e = new JudgeEngine(chart([hold(1000, 500)]));
    e.input(down(1000));
    expect(fmt(e.input(up(1500)))).toEqual(['0:tail:PERFECT@1500']);
  });

  it('release after t+dur without an update in between -> completed at t+dur by input', () => {
    const e = new JudgeEngine(chart([hold(1000, 500)]));
    e.input(down(1000));
    expect(fmt(e.input(up(1800)))).toEqual(['0:tail:PERFECT@1500']);
  });

  it('auto-missed head also misses the tail (consecutive events)', () => {
    const e = new JudgeEngine(chart([hold(1000, 500)]));
    expect(fmt(e.update(1111))).toEqual(['0:head:MISS@1111', '0:tail:MISS@1111']);
    expect(e.notes[0]).toMatchObject({ head: 'MISS', tail: 'MISS', holding: false });
    expect(e.isFinished()).toBe(true);
    expect(e.input(down(1200))).toEqual([]);
    expect(e.input(up(1500))).toEqual([]);
    expect(e.score.counts.MISS).toBe(2);
  });

  it('late head on a short hold (press at/after the end) completes the tail at once', () => {
    const e = new JudgeEngine(chart([hold(1000, 100)]));
    expect(fmt(e.input(down(1105)))).toEqual(['0:head:GOOD@1105', '0:tail:PERFECT@1105']);
    expect(e.notes[0].holding).toBe(false);
    expect(e.isFinished()).toBe(true);
  });

  it('short hold: any release after a late head is within tolerance', () => {
    const e = new JudgeEngine(chart([hold(1000, 100)]));
    e.input(down(1050)); // end-110 = 990 < 1050
    expect(fmt(e.input(up(1051)))).toEqual(['0:tail:PERFECT@1051']);
  });

  it('a duplicate key-down during an active hold is ignored (does not steal the next note)', () => {
    const e = new JudgeEngine(chart([hold(1000, 500), tap(1600)]));
    e.input(down(1000));
    expect(e.input(down(1495))).toEqual([]); // would be GOOD (-105) on the tap otherwise
    expect(e.notes[1].head).toBeNull();
    expect(fmt(e.update(1500))).toEqual(['0:tail:PERFECT@1500']);
    expect(fmt(e.input(down(1600)))).toEqual(['1:head:PERFECT@1600']);
  });

  it('hold break, then the next note in the lane can be hit', () => {
    const e = new JudgeEngine(chart([hold(1000, 500), tap(1600)]));
    e.input(down(1000));
    e.input(up(1200));
    expect(fmt(e.input(down(1590)))).toEqual(['1:head:PERFECT@1590']);
  });

  it('holds in different lanes are independent', () => {
    const e = new JudgeEngine(chart([hold(1000, 400, 0), hold(1000, 800, 3)]));
    e.input(down(1000, 0));
    e.input(down(1000, 3));
    expect(fmt(e.input(up(1100, 0)))).toEqual(['0:tail:MISS@1100']);
    expect(e.notes[1].holding).toBe(true);
    expect(fmt(e.update(1800))).toEqual(['1:tail:PERFECT@1800']);
  });
});

// ---- event ordering within update ----------------------------------------------------------------

describe('JudgeEngine update ordering', () => {
  it('tail completion due before an auto-miss is emitted first', () => {
    // hold lane 0 ends at 200; tap lane 1 at 100 is missed after 210
    const e = new JudgeEngine(chart([hold(0, 200, 0), tap(100, 1)]));
    e.input(down(0, 0));
    expect(fmt(e.update(300))).toEqual(['0:tail:PERFECT@200', '1:head:MISS@300']);
    expect(e.score.combo).toBe(0);
    expect(e.score.maxCombo).toBe(2);
  });

  it('auto-miss due before a tail completion is emitted first', () => {
    // tap lane 1 at 0 missed after 110; hold lane 0 ends at 200
    const e = new JudgeEngine(chart([hold(0, 200, 0), tap(0, 1)]));
    e.input(down(0, 0));
    expect(fmt(e.update(300))).toEqual(['1:head:MISS@300', '0:tail:PERFECT@200']);
    expect(e.score.combo).toBe(1);
    expect(e.score.maxCombo).toBe(1);
  });

  it('equal due time: tail completion precedes auto-miss (matches per-frame updates)', () => {
    // hold lane 0 ends at 210; tap lane 1 at 100 → miss due 210 (fires only at now > 210)
    const single = new JudgeEngine(chart([tap(100, 1), hold(0, 210, 0)]));
    single.input(down(0, 0));
    expect(fmt(single.update(300))).toEqual(['1:tail:PERFECT@210', '0:head:MISS@300']);
    const framed = new JudgeEngine(chart([tap(100, 1), hold(0, 210, 0)]));
    framed.input(down(0, 0));
    expect(fmt(framed.update(210))).toEqual(['1:tail:PERFECT@210']);
    expect(fmt(framed.update(211))).toEqual(['0:head:MISS@211']);
  });

  it('simultaneous misses are ordered by note index, head before tail', () => {
    const e = new JudgeEngine(chart([hold(1000, 300, 0), tap(1000, 1), hold(1000, 300, 2)]));
    expect(fmt(e.update(2000))).toEqual([
      '0:head:MISS@2000', '0:tail:MISS@2000', '1:head:MISS@2000', '2:head:MISS@2000', '2:tail:MISS@2000',
    ]);
  });

  it('several notes in one lane missed in one update come out in time order', () => {
    const e = new JudgeEngine(chart([tap(1000, 0), tap(1500, 1), tap(1200, 0)]));
    expect(fmt(e.update(5000))).toEqual(['0:head:MISS@5000', '2:head:MISS@5000', '1:head:MISS@5000']);
  });

  it('input returns pending update events before its own judgment', () => {
    const e = new JudgeEngine(chart([hold(0, 200, 0), tap(400, 1)]));
    e.input(down(0, 0));
    expect(fmt(e.input(down(400, 1)))).toEqual(['0:tail:PERFECT@200', '1:head:PERFECT@400']);
  });
});

// ---- misc ----------------------------------------------------------------------------------------

describe('JudgeEngine misc', () => {
  it('total N = taps + 2*holds', () => {
    const e = new JudgeEngine(chart([tap(0), hold(500, 200, 1), hold(900, 200, 2), tap(1000, 3)]));
    expect(e.score.total).toBe(6);
  });

  it('empty chart is finished immediately', () => {
    const e = new JudgeEngine(chart([]));
    expect(e.isFinished()).toBe(true);
    expect(e.update(1000)).toEqual([]);
    expect(e.input(down(5))).toEqual([]);
    expect(e.score.score).toBe(0);
  });

  it('works with an unsorted chart (lane order by time)', () => {
    const e = new JudgeEngine(chart([tap(2000), tap(1000)]));
    expect(fmt(e.input(down(1000)))).toEqual(['1:head:PERFECT@1000']);
    expect(fmt(e.input(down(2000)))).toEqual(['0:head:PERFECT@2000']);
  });

  it('tolerates input timestamps that go backwards', () => {
    const e = new JudgeEngine(chart([tap(1000), tap(1300)]));
    e.update(1100);
    expect(fmt(e.input(down(1050)))).toEqual(['0:head:GREAT@1050']);
    expect(fmt(e.input(down(1300)))).toEqual(['1:head:PERFECT@1300']);
  });

  it('a late-arriving input cannot revive an already auto-missed note', () => {
    const e = new JudgeEngine(chart([tap(1000), tap(1300)]));
    expect(fmt(e.update(1200))).toEqual(['0:head:MISS@1200']);
    expect(e.input(down(1050))).toEqual([]);
    expect(e.notes[1].head).toBeNull();
  });

  it('full perfect run scores 1,000,000 and finishes', () => {
    const e = new JudgeEngine(chart([tap(500, 0), hold(1000, 400, 1), tap(1000, 2), tap(2000, 3)]));
    e.input(down(500, 0)); e.input(up(520, 0));
    e.input(down(1000, 1)); e.input(down(1000, 2)); e.input(up(1030, 2));
    e.input(up(1450, 1));
    e.input(down(2000, 3));
    expect(e.isFinished()).toBe(true);
    expect(e.score.score).toBe(1_000_000);
    expect(e.score.maxCombo).toBe(5);
    expect(e.scoreKeeper.fullCombo()).toBe(true);
    expect(e.scoreKeeper.rank()).toBe('S');
  });

  it('score snapshot reflects events in order', () => {
    const e = new JudgeEngine(chart([tap(0), tap(500)]));
    e.input(down(60)); // GREAT
    e.update(1000); // MISS
    expect(e.score).toMatchObject({ judged: 2, combo: 0, maxCombo: 1, score: 350_000 });
    expect(e.score.accuracy).toBeCloseTo(35, 10);
  });
});

// ---- randomized: reference model + update-frequency independence -------------------------------

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomChart(rand: () => number): Note[] {
  const notes: Note[] = [];
  for (let lane = 0 as Lane; lane < 4; lane = (lane + 1) as Lane) {
    let t = Math.floor(rand() * 300);
    const count = 3 + Math.floor(rand() * 12);
    for (let i = 0; i < count; i++) {
      if (rand() < 0.35) {
        const dur = 100 + Math.floor(rand() * 600);
        notes.push(hold(t, dur, lane));
        t += dur + 61 + Math.floor(rand() * 300);
      } else {
        notes.push(tap(t, lane));
        t += 61 + Math.floor(rand() * 300);
      }
    }
  }
  notes.sort((a, b) => a.t - b.t || a.lane - b.lane);
  return notes;
}

/** Inputs loosely following the notes with jitter, drops, early releases and ghost taps. */
function randomInputs(notes: Note[], rand: () => number): InputEvent[] {
  const evs: InputEvent[] = [];
  for (const n of notes) {
    if (rand() < 0.15) continue; // skip note
    const p = n.t + Math.round((rand() * 2 - 1) * 140);
    evs.push(down(p, n.lane));
    const end = n.type === 'hold' ? n.t + (n.dur ?? 0) : p + 30;
    const r = Math.max(p + 1, end + Math.round((rand() * 2 - 1) * 200));
    evs.push(up(r, n.lane));
    if (rand() < 0.1) evs.push(down(p + Math.round(rand() * 50), n.lane)); // duplicate/ghost
  }
  for (let i = 0; i < 10; i++) {
    evs.push(down(Math.floor(rand() * 5000), Math.floor(rand() * 4) as Lane));
  }
  evs.sort((a, b) => a.t - b.t);
  return evs;
}

/**
 * Naive reference implementation of SPEC §3 + the determinism rules documented in judge.ts,
 * using O(n) scans and no cursors.
 */
class ReferenceJudge {
  head: (Judgment | null)[];
  tail: (Judgment | null)[];
  holding: boolean[];
  constructor(private notes: Note[]) {
    this.head = notes.map(() => null);
    this.tail = notes.map((n) => (n.type === 'hold' ? null : 'PERFECT' as Judgment)); // taps: no tail
    this.holding = notes.map(() => false);
  }
  update(now: number): JudgmentEvent[] {
    const pend: { due: number; kind: number; ev: JudgmentEvent }[] = [];
    this.notes.forEach((n, i) => {
      const end = n.t + (n.dur ?? 0);
      if (this.holding[i] && now >= end) {
        this.holding[i] = false;
        this.tail[i] = 'PERFECT';
        pend.push({ due: end, kind: 0, ev: { time: end, noteIndex: i, lane: n.lane, part: 'tail', judgment: 'PERFECT', delta: null } });
      }
      if (this.head[i] === null && now - n.t > 110) {
        this.head[i] = 'MISS';
        pend.push({ due: n.t + 110, kind: 1, ev: { time: now, noteIndex: i, lane: n.lane, part: 'head', judgment: 'MISS', delta: null } });
        if (n.type === 'hold') {
          this.tail[i] = 'MISS';
          pend.push({ due: n.t + 110, kind: 1, ev: { time: now, noteIndex: i, lane: n.lane, part: 'tail', judgment: 'MISS', delta: null } });
        }
      }
    });
    pend.sort((x, y) => x.due - y.due || x.kind - y.kind || x.ev.noteIndex - y.ev.noteIndex || (x.ev.part === 'head' ? -1 : 1));
    return pend.map((p) => p.ev);
  }
  input(e: InputEvent): JudgmentEvent[] {
    const out = this.update(e.t);
    const laneIdx = this.notes.map((_, i) => i).filter((i) => this.notes[i].lane === e.lane);
    const activeIdx = laneIdx.find((i) => this.holding[i]);
    if (e.down) {
      if (activeIdx !== undefined) return out;
      let best = -1;
      for (const i of laneIdx) {
        if (this.head[i] !== null || Math.abs(e.t - this.notes[i].t) > 110) continue;
        if (best < 0 || this.notes[i].t < this.notes[best].t) best = i;
      }
      if (best < 0) return out;
      const n = this.notes[best];
      const d = e.t - n.t;
      const j = judgeDelta(d)!;
      this.head[best] = j;
      out.push({ time: e.t, noteIndex: best, lane: n.lane, part: 'head', judgment: j, delta: d });
      if (n.type === 'hold') {
        if (e.t >= n.t + n.dur!) {
          this.tail[best] = 'PERFECT';
          out.push({ time: e.t, noteIndex: best, lane: n.lane, part: 'tail', judgment: 'PERFECT', delta: null });
        } else this.holding[best] = true;
      }
    } else if (activeIdx !== undefined) {
      const n = this.notes[activeIdx];
      const end = n.t + n.dur!;
      const j: Judgment = e.t < end - 110 ? 'MISS' : 'PERFECT';
      this.holding[activeIdx] = false;
      this.tail[activeIdx] = j;
      out.push({ time: Math.min(e.t, end), noteIndex: activeIdx, lane: n.lane, part: 'tail', judgment: j, delta: null });
    }
    return out;
  }
}

/** Strip `time` from auto-miss events (it depends on when update was called). */
function canon(evs: JudgmentEvent[]): string[] {
  const autoMissed = new Set(evs.filter((e) => e.part === 'head' && e.judgment === 'MISS').map((e) => e.noteIndex));
  return evs.map((e) => {
    const auto = e.judgment === 'MISS' && autoMissed.has(e.noteIndex);
    return `${e.noteIndex}:${e.part}:${e.judgment}:${e.delta}${auto ? '' : '@' + e.time}`;
  });
}

describe('JudgeEngine randomized', () => {
  for (let seed = 1; seed <= 300; seed++) {
    it(`seed ${seed}: matches reference, invariants hold, frame-rate independent`, () => {
      const rand = rng(seed);
      const notes = randomChart(rand);
      const inputs = randomInputs(notes, rand);
      const c = chart(notes);

      // A: inputs only + final update. B: also update every 16 ms (60 fps). C: reference.
      const a = new JudgeEngine(c);
      const b = new JudgeEngine(c);
      const ref = new ReferenceJudge(notes);
      const evA: JudgmentEvent[] = [];
      const evB: JudgmentEvent[] = [];
      const evR: JudgmentEvent[] = [];
      let frame = 0;
      for (const ie of inputs) {
        while (frame < ie.t) { evB.push(...b.update(frame)); frame += 16; }
        evA.push(...a.input(ie));
        evB.push(...b.input(ie));
        evR.push(...ref.input(ie));
      }
      const END = 1e7;
      evA.push(...a.update(END));
      evB.push(...b.update(END));
      evR.push(...ref.update(END));

      expect(evA).toEqual(evR);
      // Frame-rate independence: same judgments (auto-miss timestamps aside) and same score.
      expect(canon(evB)).toEqual(canon(evA));
      expect(b.score).toEqual(a.score);

      // Invariants
      const total = notes.reduce((s, n) => s + (n.type === 'hold' ? 2 : 1), 0);
      expect(evA).toHaveLength(total);
      expect(a.isFinished()).toBe(true);
      expect(a.score.judged).toBe(total);
      const seen = new Set(evA.map((e) => `${e.noteIndex}:${e.part}`));
      expect(seen.size).toBe(total);
      for (const ns of a.notes) {
        expect(ns.head).not.toBeNull();
        expect(ns.holding).toBe(false);
        if (ns.note.type === 'hold') expect(ns.tail).not.toBeNull();
        else expect(ns.tail).toBeNull();
        if (ns.head === 'MISS' && ns.note.type === 'hold') expect(ns.tail).toBe('MISS');
      }
      const c2 = a.score.counts;
      expect(c2.PERFECT + c2.GREAT + c2.GOOD + c2.MISS).toBe(total);
    });
  }
});
