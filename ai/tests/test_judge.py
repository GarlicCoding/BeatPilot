"""Tests for beatpilot.judge (SPEC §3–4)."""

from __future__ import annotations

import math
import random

import pytest

from beatpilot.chart import Chart, Note
from beatpilot.judge import JudgeEngine, JudgmentEvent, NoteState, ScoreKeeper, ScoreState
from beatpilot.rules import RULES, judge_delta

META = {
    "id": "t",
    "title": "T",
    "artist": "A",
    "bpm": 120,
    "offsetMs": 0,
    "level": 1,
    "lengthMs": 10000,
    "audio": {"type": "synth", "seed": 1, "style": "x"},
}


def chart(*notes: Note) -> Chart:
    return Chart(meta=dict(META), notes=list(notes))


def tap(t: int, lane: int = 0) -> Note:
    return Note(t, lane, "tap")


def hold(t: int, dur: int, lane: int = 0) -> Note:
    return Note(t, lane, "hold", dur)


def ev(time: float, idx: int, lane: int, part: str, j: str, delta: float | None) -> JudgmentEvent:
    return JudgmentEvent(time, idx, lane, part, j, delta)  # type: ignore[arg-type]


# ---------------------------------------------------------------- tap windows
@pytest.mark.parametrize(
    "delta,exp",
    [
        (0, "PERFECT"),
        (35, "PERFECT"),
        (-35, "PERFECT"),
        (36, "GREAT"),
        (-36, "GREAT"),
        (70, "GREAT"),
        (-70, "GREAT"),
        (71, "GOOD"),
        (-71, "GOOD"),
        (110, "GOOD"),
        (-110, "GOOD"),
    ],
)
def test_tap_windows_inclusive(delta: int, exp: str) -> None:
    e = JudgeEngine(chart(tap(1000)))
    out = e.input(1000 + delta, 0, True)
    assert out == [ev(1000 + delta, 0, 0, "head", exp, delta)]
    assert e.notes[0].head == exp and e.notes[0].head_delta == delta
    assert e.finished()


def test_early_outside_window_is_ghost() -> None:
    e = JudgeEngine(chart(tap(1000)))
    assert e.input(889, 0, True) == []
    assert e.notes[0].head is None
    assert e.score.judged == 0 and e.score.combo == 0
    assert e.input(890, 0, True)[0].judgment == "GOOD"


def test_late_outside_window_auto_misses_then_ghost() -> None:
    e = JudgeEngine(chart(tap(1000)))
    out = e.input(1111, 0, True)
    assert out == [ev(1111, 0, 0, "head", "MISS", None)]
    assert e.score.counts["MISS"] == 1


def test_ghost_taps_wrong_lane_and_empty() -> None:
    e = JudgeEngine(chart(tap(1000, 2)))
    assert e.input(1000, 1, True) == []
    assert e.input(1000, 1, False) == []
    assert e.input(1000, 9, True) == []  # out-of-range lane ignored
    assert e.input(1000, 2, True)[0].judgment == "PERFECT"
    assert e.input(1001, 2, True) == []  # already judged
    assert e.score.counts == {"PERFECT": 1, "GREAT": 0, "GOOD": 0, "MISS": 0}


def test_float_times() -> None:
    e = JudgeEngine(chart(tap(1000)))
    out = e.input(1035.5, 0, True)
    assert out[0].judgment == "GREAT" and out[0].delta == pytest.approx(35.5)


# ---------------------------------------------------------------- candidate selection
def test_earliest_unjudged_head_in_window() -> None:
    # two notes 80 ms apart in the same lane; a press between both windows hits the earlier
    e = JudgeEngine(chart(tap(1000), tap(1080)))
    out = e.input(1070, 0, True)
    assert out == [ev(1070, 0, 0, "head", "GREAT", 70)]
    out = e.input(1075, 0, True)
    assert out == [ev(1075, 1, 0, "head", "PERFECT", -5)]


def test_earlier_head_missed_then_later_hit() -> None:
    e = JudgeEngine(chart(tap(1000), tap(1100)))
    out = e.input(1111, 0, True)
    assert out == [ev(1111, 0, 0, "head", "MISS", None), ev(1111, 1, 0, "head", "PERFECT", 11)]
    assert e.score.combo == 1 and e.score.max_combo == 1


def test_auto_miss_boundary() -> None:
    e = JudgeEngine(chart(tap(1000)))
    assert e.update(1110) == []
    assert e.update(1110.5) == [ev(1110.5, 0, 0, "head", "MISS", None)]
    assert e.update(5000) == []
    assert e.finished()


def test_auto_miss_time_is_engine_time() -> None:
    e = JudgeEngine(chart(tap(1000), tap(1000, 1)))
    out = e.update(2000)
    assert [(x.time, x.lane) for x in out] == [(2000, 0), (2000, 1)]


def test_update_not_going_backwards() -> None:
    e = JudgeEngine(chart(tap(1000)))
    e.update(500)
    e.update(100)
    assert e.now == 500


# ---------------------------------------------------------------- holds
def test_hold_full() -> None:
    e = JudgeEngine(chart(hold(1000, 500)))
    out = e.input(1010, 0, True)
    assert out == [ev(1010, 0, 0, "head", "PERFECT", 10)]
    assert e.notes[0].holding and e.active_hold(0) is e.notes[0]
    assert e.update(1499) == []
    assert e.update(1500) == [ev(1500, 0, 0, "tail", "PERFECT", None)]
    assert not e.notes[0].holding and e.active_hold(0) is None
    assert e.input(1600, 0, False) == []
    assert e.finished() and e.score.score == 1_000_000 and e.score.max_combo == 2


def test_hold_auto_completion_time_is_end_even_if_late_update() -> None:
    e = JudgeEngine(chart(hold(1000, 500)))
    e.input(1000, 0, True)
    assert e.update(3000) == [ev(1500, 0, 0, "tail", "PERFECT", None)]


@pytest.mark.parametrize(
    "r,exp,time",
    [
        (1389, "MISS", 1389),  # r < t+dur-110 -> break
        (1389.9, "MISS", 1389.9),
        (1390, "PERFECT", 1390),  # boundary inclusive
        (1450, "PERFECT", 1450),
        (1499, "PERFECT", 1499),
        (1500, "PERFECT", 1500),  # update(1500) completes it first
    ],
)
def test_hold_release(r: float, exp: str, time: float) -> None:
    e = JudgeEngine(chart(hold(1000, 500)))
    e.input(1000, 0, True)
    out = e.input(r, 0, False)
    assert out == [ev(time, 0, 0, "tail", exp, None)]
    assert e.notes[0].tail == exp and not e.notes[0].holding
    assert e.finished()


def test_hold_break_resets_combo() -> None:
    e = JudgeEngine(chart(hold(1000, 500), tap(2000)))
    e.input(1000, 0, True)
    e.input(1100, 0, False)
    assert e.score.combo == 0 and e.score.max_combo == 1
    assert e.input(1101, 0, True) == []  # re-press after break: ghost (head already judged)
    assert e.update(1600) == []  # no auto completion after break


def test_hold_head_auto_miss_misses_tail() -> None:
    e = JudgeEngine(chart(hold(1000, 500)))
    out = e.update(1111)
    assert out == [ev(1111, 0, 0, "head", "MISS", None), ev(1111, 0, 0, "tail", "MISS", None)]
    assert e.notes[0].head == "MISS" and e.notes[0].tail == "MISS" and not e.notes[0].holding
    assert e.input(1200, 0, True) == []  # pressing later is a ghost
    assert e.update(2000) == []
    assert e.finished() and e.score.counts["MISS"] == 2


def test_hold_late_head_with_good() -> None:
    e = JudgeEngine(chart(hold(1000, 300)))
    assert e.input(1110, 0, True)[0].judgment == "GOOD"
    assert e.update(1300)[0] == ev(1300, 0, 0, "tail", "PERFECT", None)


def test_short_hold_head_after_end_completes_immediately() -> None:
    e = JudgeEngine(chart(hold(1000, 100)))
    out = e.input(1105, 0, True)
    assert out == [ev(1105, 0, 0, "head", "GOOD", 105), ev(1105, 0, 0, "tail", "PERFECT", None)]
    assert e.finished()


def test_short_hold_head_exactly_at_end() -> None:
    e = JudgeEngine(chart(hold(1000, 100)))
    out = e.input(1100, 0, True)
    assert out == [ev(1100, 0, 0, "head", "GOOD", 100), ev(1100, 0, 0, "tail", "PERFECT", None)]


def test_release_without_active_hold_ignored() -> None:
    e = JudgeEngine(chart(tap(1000), hold(2000, 400, 1)))
    e.input(1000, 0, True)
    assert e.input(1050, 0, False) == []
    assert e.input(1050, 1, False) == []


def test_key_down_during_active_hold_is_ignored() -> None:
    # SPEC §3.1 #5: a second "down" while the lane's hold is active produces nothing
    e = JudgeEngine(chart(hold(1000, 300, 0), hold(1400, 300, 0)))
    e.input(1000, 0, True)
    assert e.input(1295, 0, True) == []
    assert e.notes[1].head is None and e.notes[0].holding
    assert e.update(1300) == [ev(1300, 0, 0, "tail", "PERFECT", None)]
    # hold finished -> a fresh down is judged normally
    assert e.input(1305, 0, True) == [ev(1305, 1, 0, "head", "GOOD", -95)]


def test_key_down_after_auto_completion_same_call() -> None:
    # update(t) inside input completes the hold first, so the down at t is judged
    e = JudgeEngine(chart(hold(1000, 300, 0), tap(1400, 0)))
    e.input(1000, 0, True)
    out = e.input(1300, 0, True)
    assert out == [ev(1300, 0, 0, "tail", "PERFECT", None), ev(1300, 1, 0, "head", "GOOD", -100)]


def test_short_hold_ignores_down_in_other_case() -> None:
    e = JudgeEngine(chart(hold(1000, 200, 1)))
    e.input(1000, 1, True)
    assert e.input(1100, 1, True) == []
    assert e.input(1150, 1, False) == [ev(1150, 0, 1, "tail", "PERFECT", None)]


def test_hold_and_tap_in_other_lane() -> None:
    e = JudgeEngine(chart(hold(1000, 500, 0), tap(1200, 1)))
    e.input(1000, 0, True)
    assert e.input(1200, 1, True)[0].judgment == "PERFECT"
    assert e.notes[0].holding
    e.input(1500, 0, False)
    assert e.score.max_combo == 3


# ---------------------------------------------------------------- ordering
def test_update_orders_by_due_then_index() -> None:
    # notes are in chart (index) order; all auto-missed in one update -> due, then index
    c = chart(tap(1000, 2), hold(1000, 200, 0), tap(1000, 3), hold(1050, 300, 1))
    e = JudgeEngine(c)
    out = e.update(5000)
    assert [(x.note_index, x.part) for x in out] == [
        (0, "head"),
        (1, "head"),
        (1, "tail"),
        (2, "head"),
        (3, "head"),
        (3, "tail"),
    ]
    assert all(x.time == 5000 and x.judgment == "MISS" for x in out)
    assert e.events == out


def test_update_completion_before_miss_on_equal_due() -> None:
    # hold in lane 0 ends at 1610 (due 1610); tap lane 1 at 1500 auto-miss due 1610
    c = chart(hold(1000, 610, 0), tap(1500, 1))
    e = JudgeEngine(c)
    e.input(1000, 0, True)
    out = e.update(2000)
    assert out == [ev(1610, 0, 0, "tail", "PERFECT", None), ev(2000, 1, 1, "head", "MISS", None)]
    assert e.score.combo == 0 and e.score.max_combo == 2


def test_update_miss_due_before_completion_due() -> None:
    # tap lane 1 at 1000 (due 1110) misses before hold lane 0 completion (due 1500) even though
    # the miss's event time (now) is later than the completion's (t+dur)
    c = chart(hold(900, 600, 0), tap(1000, 1))
    e = JudgeEngine(c)
    e.input(900, 0, True)
    out = e.update(3000)
    assert out == [ev(3000, 1, 1, "head", "MISS", None), ev(1500, 0, 0, "tail", "PERFECT", None)]
    assert e.score.combo == 1 and e.score.max_combo == 1


def test_input_scored_after_due_events() -> None:
    # input in lane 0 at t; lane 3 auto-miss due earlier -> MISS scored first, then the hit
    e = JudgeEngine(chart(tap(1000, 3), tap(1111, 0)))
    out = e.input(1111, 0, True)
    assert [(x.lane, x.judgment) for x in out] == [(3, "MISS"), (0, "PERFECT")]
    assert e.score.combo == 1 and e.score.max_combo == 1


def test_completions_ordered_by_due_across_lanes() -> None:
    e = JudgeEngine(chart(hold(1000, 600, 0), hold(1000, 300, 1)))
    e.input(1000, 0, True)
    e.input(1000, 1, True)
    out = e.update(2000)
    assert [(x.time, x.lane) for x in out] == [(1300, 1), (1600, 0)]


def test_rank_tolerance() -> None:
    from beatpilot.rules import rank as rk

    assert rk(95 - 1e-12) == "S" and rk(95 - 1e-6) == "A"


# ---------------------------------------------------------------- score
def test_score_mix() -> None:
    c = chart(tap(1000), tap(2000), tap(3000), tap(4000), hold(5000, 500))
    e = JudgeEngine(c)
    e.input(1000, 0, True)  # PERFECT 1.0
    e.input(2050, 0, True)  # GREAT 0.7
    e.input(2900, 0, True)  # GOOD 0.3
    e.input(5020, 0, True)  # 4000 auto-miss, then PERFECT head
    e.input(5200, 0, False)  # break -> MISS
    s = e.score
    assert s.total == 6 and s.judged == 6 and e.finished()
    assert s.counts == {"PERFECT": 2, "GREAT": 1, "GOOD": 1, "MISS": 2}
    assert s.accuracy == pytest.approx(100 * 3.0 / 6)
    assert s.score == 500_000
    assert s.max_combo == 3 and s.combo == 0
    assert not s.full_combo and e.rank() == "D" and s.rank == "D"


def test_score_rounding_half_up() -> None:
    k = ScoreKeeper(total=8)
    k.apply(ev(0, 0, 0, "head", "GOOD", 0))  # 0.3/8 = 0.0375 -> 37500
    assert k.state.score == 37500
    k2 = ScoreKeeper(total=3)
    k2.apply(ev(0, 0, 0, "head", "PERFECT", 0))
    assert k2.state.score == 333333
    k2.apply(ev(0, 1, 0, "head", "PERFECT", 0))
    assert k2.state.score == 666667


def test_running_accuracy_uses_total() -> None:
    e = JudgeEngine(chart(tap(1000), tap(2000)))
    e.input(1000, 0, True)
    assert e.score.accuracy == pytest.approx(50.0) and e.score.score == 500_000


def test_full_combo_and_rank_s() -> None:
    e = JudgeEngine(chart(tap(1000), tap(2000, 1)))
    e.input(1000, 0, True)
    e.input(2040, 1, True)
    assert e.full_combo() and e.score.full_combo
    assert e.score.accuracy == pytest.approx(85.0) and e.rank() == "B"


def test_empty_chart() -> None:
    e = JudgeEngine(chart())
    assert e.finished() and e.score.total == 0
    assert e.input(0, 0, True) == [] and e.update(1000) == []
    assert e.score.score == 0 and e.score.accuracy == 0.0


def test_score_state_copy_and_dict() -> None:
    e = JudgeEngine(chart(tap(1000)))
    snap = e.score.copy()
    e.input(1000, 0, True)
    assert snap.judged == 0 and e.score.judged == 1
    d = e.score.to_dict()
    assert d["maxCombo"] == 1 and d["counts"]["PERFECT"] == 1 and d["total"] == 1
    assert e.events[0].to_dict() == {
        "time": 1000,
        "noteIndex": 0,
        "lane": 0,
        "part": "head",
        "judgment": "PERFECT",
        "delta": 0,
    }


def test_feed_replay() -> None:
    c = chart(tap(1000), hold(2000, 400, 1), tap(3000, 2))
    e = JudgeEngine(c)
    s = e.feed(
        [
            {"t": 1000, "lane": 0, "down": True},
            {"t": 1050, "lane": 0, "down": False},
            {"t": 2000, "lane": 1, "down": True},
            {"t": 2500, "lane": 1, "down": False},
        ]
    )
    assert e.finished() and s.counts == {"PERFECT": 3, "GREAT": 0, "GOOD": 0, "MISS": 1}


def test_notestate_done() -> None:
    ns = NoteState(hold(0, 200), 0)
    assert not ns.done
    ns.head = "PERFECT"
    assert not ns.done
    ns.tail = "PERFECT"
    assert ns.done


def test_next_head_cursor() -> None:
    e = JudgeEngine(chart(tap(1000), tap(2000)))
    assert e.next_head(0).index == 0  # type: ignore[union-attr]
    e.input(1000, 0, True)
    assert e.next_head(0).index == 1  # type: ignore[union-attr]
    e.update(9999)
    assert e.next_head(0) is None and e.next_head(1) is None


# ---------------------------------------------------------------- differential vs naive reference
class NaiveJudge:
    """Literal, O(n)-per-call transcription of SPEC §3 + §3.1 used as an oracle."""

    def __init__(self, c: Chart) -> None:
        self.c = c
        self.head: list[str | None] = [None] * len(c.notes)
        self.tail: list[str | None] = [None] * len(c.notes)
        self.holding: list[bool] = [False] * len(c.notes)
        self.log: list[JudgmentEvent] = []

    def _due(self, now: float) -> list[JudgmentEvent]:
        cand: list[tuple[tuple[float, int, int, int], JudgmentEvent]] = []
        for i, n in enumerate(self.c.notes):
            if self.holding[i] and now >= n.t + n.dur:
                self.holding[i] = False
                self.tail[i] = "PERFECT"
                cand.append(
                    ((n.t + n.dur, 0, i, 1), ev(n.t + n.dur, i, n.lane, "tail", "PERFECT", None))
                )
            if self.head[i] is None and now > n.t + 110:
                self.head[i] = "MISS"
                cand.append(((n.t + 110, 1, i, 0), ev(now, i, n.lane, "head", "MISS", None)))
                if n.is_hold:
                    self.tail[i] = "MISS"
                    cand.append(((n.t + 110, 1, i, 1), ev(now, i, n.lane, "tail", "MISS", None)))
        return [e for _, e in sorted(cand, key=lambda kv: kv[0])]

    def input(self, t: float, lane: int, down: bool) -> None:
        self.log += self._due(t)
        active = [i for i, n in enumerate(self.c.notes) if self.holding[i] and n.lane == lane]
        if down:
            if active:
                return
            cands = [
                i
                for i, n in enumerate(self.c.notes)
                if n.lane == lane and self.head[i] is None and abs(t - n.t) <= 110
            ]
            if cands:
                i = min(cands, key=lambda k: self.c.notes[k].t)
                n = self.c.notes[i]
                j = judge_delta(t - n.t)
                assert j is not None
                self.head[i] = j
                self.log.append(ev(t, i, lane, "head", j, t - n.t))
                if n.is_hold:
                    if t >= n.t + n.dur:
                        self.tail[i] = "PERFECT"
                        self.log.append(ev(t, i, lane, "tail", "PERFECT", None))
                    else:
                        self.holding[i] = True
        else:
            for i in active:
                n = self.c.notes[i]
                self.holding[i] = False
                end = n.t + n.dur
                j = "MISS" if t < end - 110 else "PERFECT"
                self.tail[i] = j
                self.log.append(ev(min(t, end), i, lane, "tail", j, None))

    def update(self, now: float) -> None:
        self.log += self._due(now)


def random_chart(rng: random.Random, n: int) -> Chart:
    notes: list[Note] = []
    free = [0] * 4
    t = 500
    while len(notes) < n:
        t += rng.choice([0, 0, 50, 100, 120, 200, 250])
        lanes = rng.sample(range(4), rng.choice([1, 1, 1, 2]))
        for lane in sorted(lanes):
            if t <= free[lane] or any(x.t == t and x.lane == lane for x in notes):
                continue
            if rng.random() < 0.3:
                dur = rng.choice([100, 150, 200, 400, 800])
                notes.append(hold(t, dur, lane))
                free[lane] = t + dur + 60
            else:
                notes.append(tap(t, lane))
                free[lane] = t + 60
    notes.sort(key=lambda x: (x.t, x.lane))
    return chart(*notes)


def random_inputs(rng: random.Random, c: Chart) -> list[tuple[float, int, bool]]:
    evs: list[tuple[float, int, bool]] = []
    for n in c.notes:
        r = rng.random()
        if r < 0.1:
            continue  # skip note
        off = rng.choice(
            [
                rng.randint(-130, 130),
                rng.gauss(0, 40),
                rng.choice([-111, -110, 110, 111, 35, -35, 70, -70]),
            ]
        )
        p = n.t + off
        rel_end = (
            n.t + n.dur + rng.choice([-300, -111, -110, -50, 0, 30])
            if n.is_hold
            else p + rng.randint(20, 80)
        )
        rel = max(p + 1, rel_end)
        evs.append((p, n.lane, True))
        evs.append((rel, n.lane, False))
    for _ in range(len(c.notes) // 3):  # ghost noise
        tt = rng.uniform(0, c.duration_ms + 300)
        lane = rng.randrange(4)
        evs.append((tt, lane, True))
        evs.append((tt + rng.randint(10, 60), lane, False))
    evs.sort(key=lambda x: (x[0], x[1], x[2]))
    return evs


@pytest.mark.parametrize("seed", range(150))
def test_differential_against_naive(seed: int) -> None:
    rng = random.Random(seed)
    c = random_chart(rng, rng.randint(5, 60))
    fast, naive = JudgeEngine(c), NaiveJudge(c)
    frame = rng.choice([None, 1000 / 60, 1000 / 144])
    inputs = random_inputs(rng, c)
    next_frame = 0.0
    for t, lane, down in inputs:
        if frame is not None:
            while next_frame < t:
                fast.update(next_frame)
                naive.update(next_frame)
                next_frame += frame
        fast.input(t, lane, down)
        naive.input(t, lane, down)
    end = c.duration_ms + 500
    fast.update(end)
    naive.update(end)
    assert fast.events == naive.log
    assert [ns.head for ns in fast.notes] == naive.head
    assert [ns.tail for ns in fast.notes] == [
        x if c.notes[i].is_hold else None for i, x in enumerate(naive.tail)
    ]
    assert fast.finished()
    assert fast.score.judged == fast.score.total == c.total_judgments
    # score invariants
    s = fast.score
    w = sum(s.counts[j] * RULES.weights[j] for j in s.counts)
    assert s.score == math.floor(1_000_000 * w / s.total + 0.5)
    assert s.max_combo >= s.combo


def test_perfect_autoplay_gives_max() -> None:
    rng = random.Random(123)
    c = random_chart(rng, 200)
    e = JudgeEngine(c)
    inputs: list[tuple[float, int, bool]] = []
    for n in c.notes:
        inputs.append((n.t, n.lane, True))
        inputs.append((n.t + (n.dur if n.is_hold else 30), n.lane, False))
    for t, lane, down in sorted(inputs, key=lambda x: (x[0], x[2], x[1])):  # releases first
        e.input(t, lane, down)
    e.update(c.duration_ms + 200)
    assert e.score.score == 1_000_000 and e.score.full_combo
    assert e.score.max_combo == c.total_judgments and e.rank() == "S"


def test_state_type() -> None:
    assert isinstance(JudgeEngine(chart(tap(1))).score, ScoreState)
