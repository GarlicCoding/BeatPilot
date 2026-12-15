"""Judgment engine and score keeping — exact mirror of ``game/src/core/judge.ts`` (SPEC §3–4).

Rules implemented (all window boundaries are **inclusive**):

* ``delta = press_time - note.t``. A press in lane L at time p judges the earliest *unjudged
  head* in lane L with ``|delta| <= GOOD``; PERFECT if ``|delta| <= 35``, GREAT if ``<= 70``,
  GOOD if ``<= 110``. If there is no candidate the press is a ghost tap and is ignored.
* Auto-miss: an unjudged head with ``now - t > GOOD`` becomes MISS at engine time ``now``
  (``delta=None``); for a hold its tail becomes MISS at the same time.
* Hold: after a non-MISS head the hold is *active* (``holding=True``). Releasing at r with
  ``r < t + dur - holdReleaseTolerance`` is a tail MISS ("hold break") at time r. Otherwise the tail
  is PERFECT, judged at ``min(r, t + dur)``; a hold still held is completed automatically by
  ``update(now)`` once ``now >= t + dur`` (event time ``t + dur``). Tail events have ``delta=None``.
* Ignored inputs (no event, no penalty): ghost taps, key-up with no active hold, key-down in a
  lane whose hold is still active, invalid lanes.
* A hold head hit at/after the hold end (``dur < GOOD``) gets its tail PERFECT immediately, with
  event time = press time.
* Canonical ordering (SPEC §3.1): :meth:`JudgeEngine.input` first runs ``update(t)`` and scores
  those events before the input's own judgment. Inside ``update(now)`` events are ordered by
  *due time* (auto tail completion due ``t + dur``; auto-miss due ``t + GOOD``); on equal due time
  tail completions come first, then note index, then head before tail. Event ``time`` is still the
  ``now`` of the update for auto-misses and ``t + dur`` for auto tail completions, so times inside
  one update are not necessarily monotonic. Events are scored in exactly the returned order.

Input/update times are expected to be non-decreasing. Engine state uses per-lane cursors, so
``input``/``update`` cost O(lanes + events) rather than O(notes).
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Literal

from .chart import Chart, Note
from .rules import JUDGMENTS, RULES, Rules, judge_delta, rank

__all__ = [
    "JudgmentEvent",
    "NoteState",
    "ScoreState",
    "ScoreKeeper",
    "JudgeEngine",
    "judge_delta",
    "rank",
    "event_sort_key",
]

Part = Literal["head", "tail"]
_PART_ORDER = {"head": 0, "tail": 1}


@dataclass(frozen=True)
class JudgmentEvent:
    """A single judgment.

    Attributes:
        time: engine time (ms) at which the judgment was made.
        note_index: index of the note in ``chart.notes``.
        lane: lane of the note.
        part: ``"head"`` or ``"tail"`` (tails exist for holds only).
        judgment: ``PERFECT`` / ``GREAT`` / ``GOOD`` / ``MISS``.
        delta: ``press - t`` in ms for pressed heads; ``None`` for auto-misses and tails.
    """

    time: float
    note_index: int
    lane: int
    part: Part
    judgment: str
    delta: float | None

    def to_dict(self) -> dict[str, object]:
        """camelCase dict matching the TS ``JudgmentEvent`` (for golden comparisons)."""
        return {
            "time": self.time,
            "noteIndex": self.note_index,
            "lane": self.lane,
            "part": self.part,
            "judgment": self.judgment,
            "delta": self.delta,
        }


def event_sort_key(ev: JudgmentEvent) -> tuple[float, int, int, int]:
    """Convenience key (time, lane, head before tail, note index) for display/grouping.

    Not the engine's scoring order — see :meth:`JudgeEngine.update` (SPEC §3.1).
    """
    return (ev.time, ev.lane, _PART_ORDER[ev.part], ev.note_index)


@dataclass
class NoteState:
    """Runtime state of a note inside the engine (mirrors TS ``NoteState``).

    Attributes:
        note: the chart note.
        index: index in ``chart.notes``.
        head: head judgment, ``None`` while unjudged.
        tail: tail judgment (holds only), ``None`` while unjudged.
        holding: hold currently active (key down after a non-MISS head).
        head_delta: ``press - t`` of the head press, ``None`` if not pressed.
    """

    note: Note
    index: int
    head: str | None = None
    tail: str | None = None
    holding: bool = False
    head_delta: float | None = None

    @property
    def done(self) -> bool:
        """True when every part of the note (head, and tail for holds) is judged."""
        return self.head is not None and (not self.note.is_hold or self.tail is not None)


@dataclass
class ScoreState:
    """Running score (mirrors TS ``ScoreState``).

    ``accuracy = 100 * Σweight / total`` and ``score = round(maxScore * Σweight / total)``
    (round half up); both are 0 for an empty chart.
    """

    score: int = 0
    accuracy: float = 0.0
    combo: int = 0
    max_combo: int = 0
    counts: dict[str, int] = field(default_factory=lambda: {j: 0 for j in JUDGMENTS})
    judged: int = 0
    total: int = 0

    @property
    def full_combo(self) -> bool:
        """True when no MISS has occurred so far."""
        return self.counts.get("MISS", 0) == 0

    @property
    def rank(self) -> str:
        """Letter rank for the current accuracy."""
        return rank(self.accuracy)

    def copy(self) -> ScoreState:
        """Return an independent copy."""
        return ScoreState(
            self.score,
            self.accuracy,
            self.combo,
            self.max_combo,
            dict(self.counts),
            self.judged,
            self.total,
        )

    def to_dict(self) -> dict[str, object]:
        """camelCase dict matching the TS ``ScoreState``."""
        return {
            "score": self.score,
            "accuracy": self.accuracy,
            "combo": self.combo,
            "maxCombo": self.max_combo,
            "counts": dict(self.counts),
            "judged": self.judged,
            "total": self.total,
        }


#: Weights are scaled by this factor to exact integers before summation (SPEC §3.1.6).
WEIGHT_SCALE = 1000


def milli_weights(rules: Rules = RULES) -> dict[str, int]:
    """Integer milli-weight per judgment (weights must be non-negative multiples of 0.001).

    Summing integers makes Σweight independent of float summation details (a naive loop gives
    ``15*1.0 + 14*0.7 + 13*0.3 == 28.699999999999996`` while Python >= 3.12 ``sum`` gives 28.7);
    mirrors ``milliWeights`` in ``game/src/core/score.ts``.
    """
    out: dict[str, int] = {}
    for j in JUDGMENTS:
        scaled = rules.weights[j] * WEIGHT_SCALE
        m = round(scaled)
        if m < 0 or abs(scaled - m) > 1e-6:
            raise ValueError(f"weight for {j} must be a non-negative multiple of 0.001: {scaled}")
        out[j] = int(m)
    return out


def exact_score(max_score: int, milli_sum: int, n: int) -> int:
    """``floor(max_score * W / (1000 * n) + 0.5)`` computed exactly with integers (0 if n == 0)."""
    if n <= 0:
        return 0
    den = WEIGHT_SCALE * n
    return (2 * max_score * milli_sum + den) // (2 * den)


class ScoreKeeper:
    """Accumulates :class:`JudgmentEvent` s into a :class:`ScoreState` (SPEC §4)."""

    def __init__(self, total: int, rules: Rules = RULES) -> None:
        self.rules = rules
        self.state = ScoreState(total=total)
        self._milli = milli_weights(rules)

    def milli_weight_sum(self) -> int:
        """Σ milli-weights (exact int), from counts in order PERFECT, GREAT, GOOD, MISS."""
        return sum(self.state.counts[j] * self._milli[j] for j in JUDGMENTS)

    def weight_sum(self) -> float:
        """Σweight (``milli_weight_sum() / 1000``, one correctly-rounded division)."""
        return self.milli_weight_sum() / WEIGHT_SCALE

    def apply(self, ev: JudgmentEvent) -> None:
        """Apply one judgment: counts, combo, max combo, score and accuracy."""
        s = self.state
        s.counts[ev.judgment] += 1
        s.judged += 1
        if ev.judgment == "MISS":
            s.combo = 0
        else:
            s.combo += 1
            s.max_combo = max(s.max_combo, s.combo)
        if s.total > 0:
            w = self.milli_weight_sum()
            s.accuracy = (w * 100) / (WEIGHT_SCALE * s.total)
            s.score = exact_score(self.rules.max_score, w, s.total)

    def rank(self) -> str:
        """Letter rank for the current accuracy."""
        return rank(self.state.accuracy, self.rules)

    def full_combo(self) -> bool:
        """True when no MISS has been recorded."""
        return self.state.full_combo


class JudgeEngine:
    """Deterministic judgment engine for one play of a chart.

    Usage::

        eng = JudgeEngine(chart)
        eng.input(1000, 0, True)    # key down in lane 0 at t=1000 ms
        eng.input(1500, 0, False)   # key up
        eng.update(60000)           # advance time (auto-misses, hold completions)
        eng.score.accuracy, eng.finished()
    """

    def __init__(self, chart: Chart, rules: Rules = RULES) -> None:
        self.chart = chart
        self.rules = rules
        self.notes: list[NoteState] = [NoteState(n, i) for i, n in enumerate(chart.notes)]
        self._good = rules.good_window
        self._tol = rules.hold_release_tolerance
        lanes = max([rules.lanes] + [n.lane + 1 for n in chart.notes])
        self._lane_notes: list[list[int]] = [[] for _ in range(lanes)]
        for ns in self.notes:
            self._lane_notes[ns.note.lane].append(ns.index)
        for lst in self._lane_notes:  # robust to unsorted input
            lst.sort(key=lambda i: self.notes[i].note.t)
        self._cursor: list[int] = [0] * lanes  # position of earliest unjudged head per lane
        self._active: list[int | None] = [None] * lanes  # active hold note index per lane
        self._keeper = ScoreKeeper(chart.total_judgments, rules)
        self._remaining = chart.total_judgments
        self.now: float = -math.inf
        #: Every event produced so far, in application order.
        self.events: list[JudgmentEvent] = []

    # ------------------------------------------------------------------ properties
    @property
    def score(self) -> ScoreState:
        """Current :class:`ScoreState` (live object; use ``.copy()`` to snapshot)."""
        return self._keeper.state

    @property
    def lanes(self) -> int:
        """Number of lanes handled."""
        return len(self._lane_notes)

    def finished(self) -> bool:
        """True when every head and tail has been judged."""
        return self._remaining == 0

    is_finished = finished

    def rank(self) -> str:
        """Letter rank for the current accuracy."""
        return self._keeper.rank()

    def full_combo(self) -> bool:
        """True when no MISS has been recorded."""
        return self._keeper.full_combo()

    def active_hold(self, lane: int) -> NoteState | None:
        """The hold currently being held in ``lane``, if any."""
        i = self._active[lane]
        return None if i is None else self.notes[i]

    def next_head(self, lane: int) -> NoteState | None:
        """The earliest unjudged head in ``lane``, if any."""
        lst = self._lane_notes[lane]
        c = self._cursor[lane]
        return self.notes[lst[c]] if c < len(lst) else None

    # ------------------------------------------------------------------ core API
    def update(self, now: float) -> list[JudgmentEvent]:
        """Advance engine time to ``now``; emit hold completions and auto-misses (SPEC §3.1 #2)."""
        return self._commit(self._collect_due(now))

    def _collect_due(self, now: float) -> list[JudgmentEvent]:
        """Mutate state for everything due at ``now``; return events in canonical order.

        Order key: ``(due, kind, note_index, part)`` where ``due`` is ``t + dur`` for an auto tail
        completion (kind 0, fires when ``now >= due``) and ``t + GOOD`` for an auto-miss (kind 1,
        fires when ``now > due``); a missed hold's tail MISS directly follows its head MISS.
        """
        if now > self.now:
            self.now = now
        keyed: list[tuple[tuple[float, int, int, int], JudgmentEvent]] = []
        for lane in range(self.lanes):
            i = self._active[lane]
            if i is not None:
                ns = self.notes[i]
                due = ns.note.t + ns.note.dur
                if now >= due:
                    ns.tail = "PERFECT"
                    ns.holding = False
                    self._active[lane] = None
                    keyed.append(
                        ((due, 0, i, 1), JudgmentEvent(due, i, lane, "tail", "PERFECT", None))
                    )
            lst = self._lane_notes[lane]
            while self._cursor[lane] < len(lst):
                ns = self.notes[lst[self._cursor[lane]]]
                due = ns.note.t + self._good
                if not now > due:
                    break
                self._cursor[lane] += 1
                ns.head = "MISS"
                keyed.append(
                    (
                        (due, 1, ns.index, 0),
                        JudgmentEvent(now, ns.index, lane, "head", "MISS", None),
                    )
                )
                if ns.note.is_hold:
                    ns.tail = "MISS"
                    keyed.append(
                        (
                            (due, 1, ns.index, 1),
                            JudgmentEvent(now, ns.index, lane, "tail", "MISS", None),
                        )
                    )
        keyed.sort(key=lambda kv: kv[0])
        return [e for _, e in keyed]

    def input(self, t: float, lane: int, down: bool) -> list[JudgmentEvent]:
        """Handle a key press (``down=True``) or release at time ``t`` in ``lane``.

        First runs ``update(t)``; those events are scored before the input's own judgment.
        Ignored (no event): ghost taps, key-up with no active hold, key-down in a lane whose hold
        is still active, and invalid lanes. Returns all events produced, in scoring order.
        """
        out = self._commit(self._collect_due(t))
        if not 0 <= lane < self.lanes:
            return out
        own: list[JudgmentEvent] = []
        if down:
            ns = self.next_head(lane) if self._active[lane] is None else None
            if ns is not None:
                delta = t - ns.note.t
                j = judge_delta(delta, self.rules)
                if j is not None:
                    self._cursor[lane] += 1
                    ns.head = j
                    ns.head_delta = delta
                    own.append(JudgmentEvent(t, ns.index, lane, "head", j, delta))
                    if ns.note.is_hold:
                        if t >= ns.note.t + ns.note.dur:
                            # Hold hit at/after its end: tail PERFECT immediately at press time.
                            ns.tail = "PERFECT"
                            own.append(JudgmentEvent(t, ns.index, lane, "tail", "PERFECT", None))
                        else:
                            ns.holding = True
                            self._active[lane] = ns.index
        else:
            i = self._active[lane]
            if i is not None:
                ns = self.notes[i]
                end = ns.note.t + ns.note.dur
                j = "MISS" if t < end - self._tol else "PERFECT"
                ns.tail = j
                ns.holding = False
                self._active[lane] = None
                own.append(JudgmentEvent(min(t, end), i, lane, "tail", j, None))
        return out + self._commit(own)

    def feed(self, events: list[dict], end_time: float | None = None) -> ScoreState:
        """Feed replay input events (``{"t", "lane", "down"}``) then advance to the end.

        Args:
            events: replay events (sorted by time).
            end_time: final ``update`` time; defaults to past the last note's end.
        """
        for e in events:
            self.input(e["t"], int(e["lane"]), bool(e["down"]))
        if end_time is None:
            end_time = self.chart.duration_ms + self._good + 1
        self.update(end_time)
        return self.score

    # ------------------------------------------------------------------ internals
    def _commit(self, evs: list[JudgmentEvent]) -> list[JudgmentEvent]:
        for ev in evs:
            self._keeper.apply(ev)
            self.events.append(ev)
        self._remaining -= len(evs)
        return evs
