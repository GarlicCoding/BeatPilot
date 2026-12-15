"""Tests for beatpilot.sim (P2 simulator)."""

from __future__ import annotations

import json
import random

import pytest

from beatpilot.chart import Chart, Note
from beatpilot.sim import END_PADDING_MS, Simulator, StepResult, chart_end_ms, run_replay

META = {
    "id": "sim-test",
    "title": "Sim Test",
    "artist": "BeatPilot",
    "bpm": 120,
    "offsetMs": 0,
    "level": 3,
    "lengthMs": 10000,
    "audio": {"type": "synth", "seed": 1, "style": "test"},
}


def make_chart(notes: list[Note]) -> Chart:
    return Chart(meta=dict(META), notes=sorted(notes, key=lambda n: (n.t, n.lane)))


def mixed_chart() -> Chart:
    """Taps on all lanes, chords, and holds; respects the lane-gap rule."""
    notes = [
        Note(1000, 0),
        Note(1250, 1),
        Note(1500, 2),
        Note(1750, 3),
        Note(2000, 0),
        Note(2000, 3),  # chord
        Note(2400, 1, "hold", 600),
        Note(2400, 2),
        Note(2700, 2),
        Note(3100, 1),
        Note(3100, 0, "hold", 300),
        Note(3600, 3, "hold", 150),
        Note(4000, 2),
        Note(4123, 1),
        Note(4377, 0),
    ]
    return make_chart(notes)


def random_chart(seed: int, n: int = 120) -> Chart:
    rng = random.Random(seed)
    free = [0] * 4
    notes: list[Note] = []
    t = 800
    while len(notes) < n:
        t += rng.choice([125, 187, 250, 333])
        lane = rng.randrange(4)
        if t <= free[lane] + 60:
            continue
        if rng.random() < 0.2:
            dur = rng.choice([150, 300, 500])
            notes.append(Note(t, lane, "hold", dur))
            free[lane] = t + dur
        else:
            notes.append(Note(t, lane))
            free[lane] = t
    return make_chart(notes)


def perfect_policy(chart: Chart):
    """Frame-quantized perfect player: press on the frame nearest each head, hold to the end."""

    def policy(sim: Simulator) -> list[bool]:
        half = sim.frame_ms / 2
        now = sim.frame * sim.frame_ms  # time of the frame about to be stepped
        out = [False] * 4
        for n in chart.notes:
            if n.type == "hold":
                if n.t - half <= now < n.t + n.dur:
                    out[n.lane] = True
            elif n.t - half <= now < n.t + half:
                out[n.lane] = True
        return out

    return policy


def run_until_done(sim: Simulator, policy) -> list[StepResult]:
    results = []
    for _ in range(100000):
        r = sim.step(policy(sim))
        results.append(r)
        if r.done:
            break
    else:  # pragma: no cover
        pytest.fail("simulation never finished")
    return results


# --------------------------------------------------------------------------- timing & done
def test_frame_times_are_fixed_timestep():
    sim = Simulator(mixed_chart(), fps=60)
    times = [sim.step([False] * 4).now for _ in range(4)]
    assert times == pytest.approx([0.0, 1000 / 60, 2000 / 60, 3000 / 60])


def test_idle_player_misses_everything_and_finishes():
    chart = mixed_chart()
    sim = Simulator(chart)
    results = run_until_done(sim, lambda s: [False] * 4)
    assert results[-1].done
    assert results[-1].now >= chart_end_ms(chart) + END_PADDING_MS
    assert results[-2].done is False
    s = sim.score
    assert s.judged == s.total == chart.total_judgments
    assert s.counts["MISS"] == s.total
    assert s.accuracy == 0
    assert sim.replay()["events"] == []


def test_empty_chart_done_after_padding():
    sim = Simulator(make_chart([]), fps=100)
    results = run_until_done(sim, lambda s: [False] * 4)
    assert results[-1].now == pytest.approx(END_PADDING_MS)


def test_step_validates_action_length():
    sim = Simulator(mixed_chart())
    with pytest.raises(ValueError):
        sim.step([True, False])


@pytest.mark.parametrize(
    "kwargs", [{"fps": 0}, {"speed": 0}, {"input_latency_ms": -1}, {"jitter_ms": -2}]
)
def test_invalid_constructor_args(kwargs):
    with pytest.raises(ValueError):
        Simulator(mixed_chart(), **kwargs)


# --------------------------------------------------------------------------- perfect player
@pytest.mark.parametrize("fps", [60, 120, 144])
def test_perfect_frame_quantized_player(fps):
    chart = random_chart(seed=fps)
    sim = Simulator(chart, fps=fps)
    run_until_done(sim, perfect_policy(chart))
    s = sim.score
    assert s.judged == s.total
    assert s.counts["MISS"] == 0
    assert s.accuracy >= 99.0
    assert s.max_combo == s.total


def test_perfect_player_mixed_chart_all_perfect():
    chart = mixed_chart()
    sim = Simulator(chart, fps=60)
    run_until_done(sim, perfect_policy(chart))
    assert sim.score.counts["PERFECT"] == chart.total_judgments
    assert sim.score.score == 1_000_000


def test_edges_become_input_events_at_frame_time():
    chart = make_chart([Note(1000, 1)])
    sim = Simulator(chart, fps=50)  # 20 ms frames, frame 50 == 1000 ms
    for f in range(60):
        r = sim.step([False, f == 50, False, False])
        if f == 50:
            assert [(e.part, e.judgment, e.delta) for e in r.events] == [("head", "PERFECT", 0)]
            assert r.inputs[0].t == 1000 and r.inputs[0].down
    assert sim.replay()["events"] == [
        {"t": 1000.0, "lane": 1, "down": True},
        {"t": 1020.0, "lane": 1, "down": False},
    ]


def test_holding_key_does_not_repeat_presses():
    chart = make_chart([Note(1000, 0), Note(1200, 0)])
    sim = Simulator(chart, fps=50)
    run_until_done(sim, lambda s: [s.frame >= 50, False, False, False])
    # Single press at 1000 -> first note PERFECT, second never pressed -> MISS.
    assert sim.score.counts["PERFECT"] == 1 and sim.score.counts["MISS"] == 1
    assert len(sim.replay()["events"]) == 1


# --------------------------------------------------------------------------- latency & jitter
def test_input_latency_delays_events():
    chart = make_chart([Note(1000, 2)])
    sim = Simulator(chart, fps=50, input_latency_ms=50)
    hit = None
    for f in range(80):
        r = sim.step([False, False, f == 50, False])
        for e in r.events:
            if e.part == "head":
                hit = (r.now, e.judgment, e.delta)
    assert hit == (1060.0, "GREAT", 50)  # event at 1050, delivered on the 1060 frame
    assert sim.replay()["events"][0]["t"] == 1050.0
    assert sim.pressed == [False] * 4


def test_latency_reduces_accuracy_of_perfect_player():
    chart = random_chart(seed=3)
    base = Simulator(chart, fps=120)
    run_until_done(base, perfect_policy(chart))
    late = Simulator(chart, fps=120, input_latency_ms=60)
    run_until_done(late, perfect_policy(chart))
    assert late.score.accuracy < base.score.accuracy
    assert late.score.counts["PERFECT"] < base.score.counts["PERFECT"]


def test_jitter_is_seeded_and_reproducible():
    chart = random_chart(seed=5)
    a = Simulator(chart, fps=60, jitter_ms=25, seed=42)
    b = Simulator(chart, fps=60, jitter_ms=25, seed=42)
    c = Simulator(chart, fps=60, jitter_ms=25, seed=7)
    for sim in (a, b, c):
        run_until_done(sim, perfect_policy(chart))
    assert a.replay() == b.replay()
    assert a.replay() != c.replay()
    assert a.score.accuracy < 100
    # Per-lane event order is preserved: presses and releases alternate.
    for lane in range(4):
        downs = [e["down"] for e in a.replay()["events"] if e["lane"] == lane]
        assert downs == [i % 2 == 0 for i in range(len(downs))]


def test_reset_restarts_identically():
    chart = random_chart(seed=9, n=40)
    sim = Simulator(chart, fps=60, jitter_ms=10, seed=1)
    run_until_done(sim, perfect_policy(chart))
    first = (sim.replay(), sim.score.to_dict())
    sim.reset()
    assert sim.frame == 0 and sim.score.judged == 0 and sim.replay()["events"] == []
    run_until_done(sim, perfect_policy(chart))
    assert (sim.replay(), sim.score.to_dict()) == first


# --------------------------------------------------------------------------- visible notes
def test_visible_notes_window_and_states():
    chart = make_chart([Note(500, 0, "hold", 1000), Note(1100, 1), Note(1600, 2), Note(3000, 3)])
    sim = Simulator(chart, fps=100, speed=0.6)  # window = 1200 ms
    assert sim.window_ms == pytest.approx(1200)
    sim.step([False] * 4)  # now = 0
    assert [ns.index for ns in sim.visible_notes()] == [0, 1]
    assert [ns.index for ns in sim.visible_notes(window_ms=2000)] == [0, 1, 2]
    while sim.now < 500:
        sim.step([sim.frame >= 50, False, False, False])
    # hold head judged but holding -> still visible; window now reaches 1700
    vis = sim.visible_notes()
    assert vis[0].index == 0 and vis[0].holding and vis[0].head == "PERFECT"
    assert [ns.index for ns in vis] == [0, 1, 2]
    while sim.now < 1300:
        sim.step([True, False, False, False])
    # note 1 auto-missed (judged) -> hidden; hold still active
    assert [ns.index for ns in sim.visible_notes()] == [0, 2]


def test_speed_changes_window():
    sim = Simulator(mixed_chart(), speed=1.2)
    assert sim.window_ms == pytest.approx(600)


# --------------------------------------------------------------------------- replays
def test_replay_format_and_json_roundtrip():
    chart = mixed_chart()
    sim = Simulator(chart, fps=60, jitter_ms=8, seed=3)
    run_until_done(sim, perfect_policy(chart))
    rep = sim.replay(player="autoplay")
    assert rep["chartId"] == "sim-test" and rep["player"] == "autoplay"
    assert set(rep["events"][0]) == {"t", "lane", "down"}
    ts = [e["t"] for e in rep["events"]]
    assert ts == sorted(ts)
    again = json.loads(json.dumps(rep))
    assert run_replay(chart, again).to_dict() == run_replay(chart, rep).to_dict()


@pytest.mark.parametrize("latency,jitter", [(0, 0), (30, 0), (0, 20), (45, 15)])
def test_run_replay_matches_simulator(latency, jitter):
    chart = random_chart(seed=11)
    sim = Simulator(chart, fps=60, input_latency_ms=latency, jitter_ms=jitter, seed=2)
    run_until_done(sim, perfect_policy(chart))
    rs = run_replay(chart, sim.replay())
    s = sim.score
    assert rs.counts == s.counts
    assert rs.score == s.score
    assert rs.accuracy == pytest.approx(s.accuracy)
    assert rs.judged == rs.total


def test_run_replay_uses_exact_times_not_frames():
    chart = make_chart([Note(1000, 0), Note(2000, 1)])
    rep = {
        "chartId": "sim-test",
        "player": "human",
        "events": [
            {"t": 2036, "lane": 1, "down": True},  # unsorted on purpose
            {"t": 1035, "lane": 0, "down": True},
            {"t": 1100, "lane": 0, "down": False},
            {"t": 2100, "lane": 1, "down": False},
        ],
    }
    s = run_replay(chart, rep)
    assert s.counts["PERFECT"] == 1 and s.counts["GREAT"] == 1
    assert s.judged == s.total == 2


def test_run_replay_empty_events_all_miss():
    chart = mixed_chart()
    s = run_replay(chart, {"chartId": "x", "player": "rl", "events": []})
    assert s.counts["MISS"] == chart.total_judgments


def test_run_helper_returns_score():
    chart = mixed_chart()
    sim = Simulator(chart)
    score = sim.run(perfect_policy(chart))
    assert sim.done and score.accuracy == 100


def _visible_notes_naive(sim: Simulator, window_ms: float | None = None) -> list:
    """The pre-P2 O(n) implementation, kept as the reference for the cursor version."""
    window = sim.window_ms if window_ms is None else float(window_ms)
    horizon = sim.now + window
    return [
        ns for ns in sim.engine.notes if (ns.head is None or ns.holding) and ns.note.t <= horizon
    ]


@pytest.mark.parametrize("seed", range(12))
def test_visible_notes_matches_naive_scan_randomized(seed):
    """PERF P2: cursor-based visible_notes returns exactly the naive scan's list, every frame."""
    rng = random.Random(1000 + seed)
    chart = random_chart(seed, n=rng.choice([1, 40, 150]))
    if seed % 3 == 1:  # unsorted note list (judge sorts lanes itself) -> still identical
        notes = list(chart.notes)
        rng.shuffle(notes)
        chart = Chart(meta=dict(META), notes=notes)
    sim = Simulator(
        chart,
        speed=rng.choice([0.45, 0.6, 1.3]),
        fps=rng.choice([30, 60, 144]),
        input_latency_ms=rng.choice([0, 12.5]),
        jitter_ms=rng.choice([0.0, 25.0]),
        seed=seed,
    )
    good = perfect_policy(chart)
    windows = [None, 0.0, -50.0, 333.3, 5000.0, 1e9]
    keys = [False] * 4
    frames = 0
    while True:
        mode = rng.random()
        if mode < 0.5:
            keys = good(sim)
        elif mode < 0.8:  # random mashing / holding produces ghost taps, early releases, misses
            keys = [k if rng.random() < 0.8 else not k for k in keys]
        r = sim.step(keys)
        frames += 1
        for w in rng.sample(windows, 2):
            got = sim.visible_notes(w)
            want = _visible_notes_naive(sim, w)
            assert [id(ns) for ns in got] == [id(ns) for ns in want], (frames, w)
        if r.done:
            break
        if frames == 200 and seed % 4 == 0:  # reset mid-song rebuilds the cursors
            sim.reset()
    assert sim.visible_notes() == [] == _visible_notes_naive(sim)


def test_visible_notes_rebuilds_when_engine_replaced():
    from beatpilot.judge import JudgeEngine

    chart = mixed_chart()
    sim = Simulator(chart)
    for _ in range(150):
        sim.step([True] * 4)
    sim.visible_notes()
    sim.engine = JudgeEngine(chart)  # fresh, nothing judged
    assert [ns.index for ns in sim.visible_notes(1e9)] == list(range(len(chart.notes)))
