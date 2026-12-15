"""Naive O(n)-scan judge: a PERF BASELINE ONLY (mirror of ``naive_judge.ts``; unused by the AI).

Same SPEC §3 / §3.1 rules as :class:`beatpilot.judge.JudgeEngine`, implemented the "textbook" way:
every ``update(now)`` scans ALL notes for auto-misses and due hold tails, every ``input()`` scans
all notes for the candidate head / active hold. Results are identical to the per-lane-cursor engine
(``judge_bench.py`` asserts equal score, counts and max combo); only the asymptotic cost differs.
"""

from __future__ import annotations

from workload import ROOT  # noqa: F401  (puts ai/ on sys.path)

from beatpilot.chart import Chart
from beatpilot.judge import JudgmentEvent, NoteState, ScoreKeeper, ScoreState
from beatpilot.rules import RULES, Rules, judge_delta


class NaiveJudge:
    def __init__(self, chart: Chart, rules: Rules = RULES) -> None:
        self.rules = rules
        self.notes = [NoteState(n, i) for i, n in enumerate(chart.notes)]
        self._good = rules.good_window
        self._tol = rules.hold_release_tolerance
        self._keeper = ScoreKeeper(chart.total_judgments, rules)

    @property
    def score(self) -> ScoreState:
        return self._keeper.state

    def update(self, now: float) -> list[JudgmentEvent]:
        keyed: list[tuple[tuple[float, int, int, int], JudgmentEvent]] = []
        good = self._good
        for ns in self.notes:  # full scan, every call
            n = ns.note
            if ns.holding:
                end = n.t + n.dur
                if now >= end:
                    ns.tail = "PERFECT"
                    ns.holding = False
                    keyed.append(
                        (
                            (end, 0, ns.index, 1),
                            JudgmentEvent(end, ns.index, n.lane, "tail", "PERFECT", None),
                        )
                    )
            elif ns.head is None and now - n.t > good:
                due = n.t + good
                ns.head = "MISS"
                keyed.append(
                    (
                        (due, 1, ns.index, 0),
                        JudgmentEvent(now, ns.index, n.lane, "head", "MISS", None),
                    )
                )
                if n.is_hold:
                    ns.tail = "MISS"
                    keyed.append(
                        (
                            (due, 1, ns.index, 1),
                            JudgmentEvent(now, ns.index, n.lane, "tail", "MISS", None),
                        )
                    )
        keyed.sort(key=lambda kv: kv[0])
        out = [e for _, e in keyed]
        for ev in out:
            self._keeper.apply(ev)
        return out

    def input(self, t: float, lane: int, down: bool) -> list[JudgmentEvent]:
        out = self.update(t)
        if not 0 <= lane < self.rules.lanes:
            return out
        active = None
        for ns in self.notes:  # full scan for the active hold
            if ns.holding and ns.note.lane == lane:
                active = ns
        own: list[JudgmentEvent] = []
        if down:
            if active is not None:
                return out
            best = None
            for ns in self.notes:  # full scan for the earliest unjudged head in the window
                if ns.note.lane != lane or ns.head is not None:
                    continue
                if abs(t - ns.note.t) > self._good:
                    continue
                if best is None or ns.note.t < best.note.t:
                    best = ns
            if best is None:
                return out
            delta = t - best.note.t
            j = judge_delta(delta, self.rules)
            assert j is not None
            best.head = j
            best.head_delta = delta
            own.append(JudgmentEvent(t, best.index, lane, "head", j, delta))
            if best.note.is_hold:
                if t >= best.note.t + best.note.dur:
                    best.tail = "PERFECT"
                    own.append(JudgmentEvent(t, best.index, lane, "tail", "PERFECT", None))
                else:
                    best.holding = True
        elif active is not None:
            end = active.note.t + active.note.dur
            j = "MISS" if t < end - self._tol else "PERFECT"
            active.tail = j
            active.holding = False
            own.append(JudgmentEvent(min(t, end), active.index, lane, "tail", j, None))
        for ev in own:
            self._keeper.apply(ev)
        return out + own
