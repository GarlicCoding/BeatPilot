/**
 * Naive O(n)-scan judge — a PERF BASELINE ONLY (never used by the game).
 *
 * Implements the same SPEC §3 / §3.1 rules as game/src/core/judge.ts, but the "textbook" way:
 * every `update(now)` scans ALL notes for auto-misses / due hold tails, and every `input()` scans
 * all notes for the candidate head / active hold. Results are identical to JudgeEngine (the
 * benchmark asserts equal score, counts and maxCombo); only the asymptotic cost differs.
 */
import type { Chart, InputEvent, Judgment, JudgmentEvent, Lane, NoteState } from '../../game/src/core/types';
import { rules as defaultRules, type Rules } from '../../game/src/core/rules';
import { judgeDelta } from '../../game/src/core/judge';
import { ScoreKeeper } from '../../game/src/core/score';

interface Pending {
  due: number;
  kind: 0 | 1;
  ev: JudgmentEvent;
}

export class NaiveJudge {
  readonly notes: NoteState[];
  readonly keeper: ScoreKeeper;
  private readonly r: Readonly<Rules>;

  constructor(chart: Chart, r: Readonly<Rules> = defaultRules) {
    this.r = r;
    this.notes = chart.notes.map((note, index) => ({ note, index, head: null, tail: null, holding: false, headDelta: null }));
    let total = 0;
    for (const n of chart.notes) total += n.type === 'hold' ? 2 : 1;
    this.keeper = new ScoreKeeper(total, r);
  }

  get score() {
    return this.keeper.state;
  }

  update(now: number): JudgmentEvent[] {
    const pending: Pending[] = [];
    const good = this.r.windows.GOOD;
    for (const ns of this.notes) {
      const n = ns.note;
      if (ns.holding) {
        const end = n.t + (n.dur ?? 0);
        if (now >= end) pending.push({ due: end, kind: 0, ev: this.tail(ns, 'PERFECT', end) });
      } else if (ns.head === null && now - n.t > good) {
        const due = n.t + good;
        pending.push({ due, kind: 1, ev: this.head(ns, 'MISS', now, null) });
        if (n.type === 'hold') pending.push({ due, kind: 1, ev: this.tail(ns, 'MISS', now) });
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
    const out = pending.map((p) => p.ev);
    for (const ev of out) this.keeper.apply(ev);
    return out;
  }

  input(ev: InputEvent): JudgmentEvent[] {
    const out = this.update(ev.t);
    const lane = ev.lane;
    if (lane < 0 || lane >= this.r.lanes) return out;
    // Active hold in this lane? (full scan)
    let active: NoteState | null = null;
    for (const ns of this.notes) if (ns.holding && ns.note.lane === lane) active = ns;
    if (ev.down) {
      if (active) return out;
      // Earliest unjudged head in the lane within the GOOD window (full scan).
      let best: NoteState | null = null;
      for (const ns of this.notes) {
        if (ns.note.lane !== lane || ns.head !== null) continue;
        if (Math.abs(ev.t - ns.note.t) > this.r.windows.GOOD) continue;
        if (best === null || ns.note.t < best.note.t) best = ns;
      }
      if (!best) return out;
      const delta = ev.t - best.note.t;
      const j = judgeDelta(delta, this.r) as Judgment;
      this.emit(out, this.head(best, j, ev.t, delta));
      if (best.note.type === 'hold') {
        best.holding = true;
        if (ev.t >= best.note.t + (best.note.dur ?? 0)) this.emit(out, this.tail(best, 'PERFECT', ev.t));
      }
    } else if (active) {
      const end = active.note.t + (active.note.dur ?? 0);
      const j: Judgment = ev.t < end - this.r.holdReleaseTolerance ? 'MISS' : 'PERFECT';
      this.emit(out, this.tail(active, j, Math.min(ev.t, end)));
    }
    return out;
  }

  private emit(out: JudgmentEvent[], ev: JudgmentEvent): void {
    out.push(ev);
    this.keeper.apply(ev);
  }

  private head(ns: NoteState, j: Judgment, time: number, delta: number | null): JudgmentEvent {
    ns.head = j;
    ns.headDelta = delta;
    return { time, noteIndex: ns.index, lane: ns.note.lane as Lane, part: 'head', judgment: j, delta };
  }

  private tail(ns: NoteState, j: Judgment, time: number): JudgmentEvent {
    ns.tail = j;
    ns.holding = false;
    return { time, noteIndex: ns.index, lane: ns.note.lane as Lane, part: 'tail', judgment: j, delta: null };
  }
}
