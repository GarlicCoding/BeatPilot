/**
 * Judgment engine per docs/SPEC.md §3. The Python mirror (`ai/beatpilot/judge.py`) must behave
 * identically; golden tests replay the same inputs through both.
 *
 * Determinism rules (beyond the SPEC text, chosen so results do not depend on how often the host
 * calls `update`):
 *  1. `input(ev)` first runs `update(ev.t)`, so auto-misses / auto tail completions that are due by
 *     the input time are emitted (and scored) BEFORE the input's own judgment.
 *  2. Within one `update(now)`, due events are emitted in order of their due time
 *     (auto-miss: `t + GOOD`, tail completion: `t + dur`); on equal due time tail completions come
 *     first (they fire at `now >= due`, auto-misses only at `now > due`); then note index; then
 *     head before tail. An auto-missed hold head is immediately followed by its tail MISS.
 *  3. Event `time`: press → press time; release → `min(r, t + dur)`; auto-miss → `now` of the
 *     update that detected it; auto tail completion → `t + dur`.
 *  4. A press whose head is judged at or after the hold end (possible when dur < GOOD) completes
 *     the tail at once, PERFECT, with time = press time.
 *  5. Ignored inputs (no penalty, no event): a key-down with no candidate head (ghost tap), a
 *     key-down in a lane whose hold is currently active (the key is already down — a duplicate
 *     down must not steal the next note and orphan the active tail), a key-up with no active hold.
 *
 * Complexity: per-lane cursors make `input` O(1) and `update` O(lanes + events).
 */
import type { Chart, IJudgeEngine, InputEvent, Judgment, JudgmentEvent, Lane, Note, NoteState, ScoreState } from './types';
import { rules as defaultRules, type Rules, type TimedJudgment } from './rules';
import { ScoreKeeper } from './score';

const TIMED: readonly TimedJudgment[] = ['PERFECT', 'GREAT', 'GOOD'];

/** Judgment for an absolute timing error, or null if outside every window (inclusive bounds). */
export function judgeDelta(absMs: number, r: Readonly<Rules> = defaultRules): Judgment | null {
  const a = Math.abs(absMs);
  for (const j of TIMED) if (a <= r.windows[j]) return j;
  return null;
}

/** Number of judgments a chart produces: taps + 2 * holds. */
function totalJudgments(notes: readonly Note[]): number {
  let n = 0;
  for (const note of notes) n += note.type === 'hold' ? 2 : 1;
  return n;
}

/** A judgment detected during `update`, waiting to be ordered and emitted. */
interface Pending {
  due: number;
  /** 0 = tail completion, 1 = auto-miss (tie-break on equal due time). */
  kind: 0 | 1;
  ev: JudgmentEvent;
}

export class JudgeEngine implements IJudgeEngine {
  readonly notes: NoteState[];
  private readonly keeper: ScoreKeeper;
  private readonly r: Readonly<Rules>;
  private readonly missAfter: number; // windows.GOOD
  /** Note indices per lane, sorted by hit time. */
  private readonly laneNotes: number[][];
  /** Per lane: position in laneNotes of the earliest unjudged head (judged heads form a prefix). */
  private readonly cursor: number[];
  /** Per lane: index of the active (held) hold note, or -1. */
  private readonly active: number[];
  private remaining: number;

  constructor(chart: Chart, r: Readonly<Rules> = defaultRules) {
    this.r = r;
    this.missAfter = r.windows.GOOD;
    this.notes = chart.notes.map((note, index) => ({
      note,
      index,
      head: null,
      tail: null,
      holding: false,
      headDelta: null,
    }));
    this.laneNotes = Array.from({ length: r.lanes }, () => [] as number[]);
    for (const ns of this.notes) {
      const list = this.laneNotes[ns.note.lane];
      if (!list) throw new RangeError(`note ${ns.index}: invalid lane ${ns.note.lane}`);
      list.push(ns.index);
    }
    // Stable sort by time: the chart should already be sorted, but do not rely on it.
    for (const list of this.laneNotes) list.sort((a, b) => chart.notes[a].t - chart.notes[b].t || a - b);
    this.cursor = new Array<number>(r.lanes).fill(0);
    this.active = new Array<number>(r.lanes).fill(-1);
    const total = totalJudgments(chart.notes);
    this.remaining = total;
    this.keeper = new ScoreKeeper(total, r);
  }

  get score(): ScoreState {
    return this.keeper.state;
  }

  /** The underlying score keeper (rank / full-combo helpers). */
  get scoreKeeper(): ScoreKeeper {
    return this.keeper;
  }

  isFinished(): boolean {
    return this.remaining === 0;
  }

  input(ev: InputEvent): JudgmentEvent[] {
    const out = this.update(ev.t);
    const lane = ev.lane;
    if (!this.laneNotes[lane]) return out; // unknown lane: ignore
    if (ev.down) this.press(lane, ev.t, out);
    else this.release(lane, ev.t, out);
    return out;
  }

  update(now: number): JudgmentEvent[] {
    const pending: Pending[] = [];
    for (let lane = 0; lane < this.laneNotes.length; lane++) {
      // Tail completion of the active hold.
      const a = this.active[lane];
      if (a >= 0) {
        const end = holdEnd(this.notes[a].note);
        if (now >= end) {
          pending.push({ due: end, kind: 0, ev: this.judgeTail(a, 'PERFECT', end) });
        }
      }
      // Auto-miss of heads strictly past the GOOD window (prefix of the lane).
      const list = this.laneNotes[lane];
      while (this.cursor[lane] < list.length) {
        const idx = list[this.cursor[lane]];
        const ns = this.notes[idx];
        if (now - ns.note.t <= this.missAfter) break;
        this.cursor[lane]++;
        const due = ns.note.t + this.missAfter;
        pending.push({ due, kind: 1, ev: this.judgeHead(idx, 'MISS', now, null) });
        if (ns.note.type === 'hold') pending.push({ due, kind: 1, ev: this.judgeTail(idx, 'MISS', now) });
      }
    }
    if (pending.length > 1) {
      pending.sort(
        (x, y) =>
          x.due - y.due ||
          x.kind - y.kind ||
          x.ev.noteIndex - y.ev.noteIndex ||
          (x.ev.part === y.ev.part ? 0 : x.ev.part === 'head' ? -1 : 1),
      );
    }
    const out: JudgmentEvent[] = new Array(pending.length);
    for (let i = 0; i < pending.length; i++) {
      out[i] = pending[i].ev;
      this.keeper.apply(out[i]);
    }
    return out;
  }

  // ---- internals -------------------------------------------------------------------------------

  private press(lane: number, p: number, out: JudgmentEvent[]): void {
    if (this.active[lane] >= 0) return; // duplicate key-down while holding
    const list = this.laneNotes[lane];
    const c = this.cursor[lane];
    if (c >= list.length) return; // ghost tap
    const idx = list[c];
    const ns = this.notes[idx];
    const delta = p - ns.note.t;
    const j = judgeDelta(delta, this.r);
    // Heads before the cursor are judged; heads after it are later still. update(p) has already
    // auto-missed anything with delta > GOOD, so the cursor head is the only possible candidate.
    if (j === null) return; // ghost tap (too early)
    this.cursor[lane]++;
    this.emit(out, this.judgeHead(idx, j, p, delta));
    if (ns.note.type === 'hold') {
      ns.holding = true;
      this.active[lane] = idx;
      // Head landed at/after the hold end: nothing left to hold.
      if (p >= holdEnd(ns.note)) this.emit(out, this.judgeTail(idx, 'PERFECT', p));
    }
  }

  private release(lane: number, r: number, out: JudgmentEvent[]): void {
    const a = this.active[lane];
    if (a < 0) return; // key-up without an active hold
    const end = holdEnd(this.notes[a].note);
    // update(r) already completed holds with end <= r, so here r < end.
    const j: Judgment = r < end - this.r.holdReleaseTolerance ? 'MISS' : 'PERFECT';
    this.emit(out, this.judgeTail(a, j, Math.min(r, end)));
  }

  private emit(out: JudgmentEvent[], ev: JudgmentEvent): void {
    out.push(ev);
    this.keeper.apply(ev);
  }

  /** Mutates note state for a head judgment and returns the (not yet scored) event. */
  private judgeHead(idx: number, j: Judgment, time: number, delta: number | null): JudgmentEvent {
    const ns = this.notes[idx];
    ns.head = j;
    ns.headDelta = delta;
    this.remaining--;
    return { time, noteIndex: idx, lane: ns.note.lane as Lane, part: 'head', judgment: j, delta };
  }

  /** Mutates note state for a tail judgment (ending any active hold) and returns the event. */
  private judgeTail(idx: number, j: Judgment, time: number): JudgmentEvent {
    const ns = this.notes[idx];
    ns.tail = j;
    ns.holding = false;
    if (this.active[ns.note.lane] === idx) this.active[ns.note.lane] = -1;
    this.remaining--;
    return { time, noteIndex: idx, lane: ns.note.lane as Lane, part: 'tail', judgment: j, delta: null };
  }
}

function holdEnd(note: Note): number {
  return note.t + (note.dur ?? 0);
}
