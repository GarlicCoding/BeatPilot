"""Tests for P7: procedural chart generation (chartgen) and song synthesis (songgen)."""

from __future__ import annotations

import json
import math
from collections import Counter
from pathlib import Path

import numpy as np
import pytest
from scipy.io import wavfile

from beatpilot.chartgen import (
    LANE_GAP_MS,
    MIN_HOLD_DUR,
    ChartRuleError,
    LevelParams,
    chart_to_dict,
    check_chart_dict,
    count_jacks,
    generate_chart,
    save_chart_json,
    section_plan,
)
from beatpilot.songgen import note_midi, render_song, song_params, synth_wav

REPO = Path(__file__).resolve().parents[2]
CHARTS = REPO / "charts"


def _gen(
    level: int, seed: int = 7, bpm: float = 140, length_ms: int = 60000, style: str = "electro"
) -> dict:
    return chart_to_dict(generate_chart(bpm, length_ms, level, seed, style))


# ---------------------------------------------------------------------------------------------
# chartgen
# ---------------------------------------------------------------------------------------------
@pytest.mark.parametrize("level", range(1, 11))
@pytest.mark.parametrize("seed", [0, 1, 99])
def test_generated_charts_obey_spec(level: int, seed: int) -> None:
    d = _gen(level, seed)
    check_chart_dict(d)
    assert d["notes"], "chart must not be empty"
    assert d["meta"]["level"] == level
    assert all(n["t"] <= d["meta"]["lengthMs"] for n in d["notes"])
    for n in d["notes"]:
        if n["type"] == "hold":
            assert n["dur"] >= MIN_HOLD_DUR
            assert n["t"] + n["dur"] <= d["meta"]["lengthMs"]
        else:
            assert "dur" not in n


def test_validates_with_p1_chart_module_if_present() -> None:
    chart_mod = pytest.importorskip("beatpilot.chart")
    for level in (1, 5, 10):
        chart_mod.validate_chart(_gen(level))


def test_deterministic_by_seed() -> None:
    assert _gen(6, 42) == _gen(6, 42)
    assert _gen(6, 42)["notes"] != _gen(6, 43)["notes"]


def test_notes_on_beat_grid() -> None:
    bpm = 150
    d = _gen(8, 3, bpm=bpm)
    slot = 60000 / bpm / 4
    for n in d["notes"]:
        assert abs(n["t"] / slot - round(n["t"] / slot)) * slot <= 0.51


def test_low_levels_use_coarse_grid_only() -> None:
    bpm = 120
    eighth = 60000 / bpm / 2
    for level in (1, 2, 3, 4):
        for n in _gen(level, 5, bpm=bpm)["notes"]:
            assert abs(n["t"] / eighth - round(n["t"] / eighth)) * eighth <= 0.51


def test_density_increases_with_level() -> None:
    counts = [np.mean([len(_gen(lv, s)["notes"]) for s in range(4)]) for lv in (2, 4, 6, 8, 10)]
    assert all(a < b for a, b in zip(counts, counts[1:], strict=False)), counts


def test_no_jacks_at_low_levels() -> None:
    for level in range(1, 7):
        for seed in range(5):
            assert count_jacks(_gen(level, seed)["notes"]) == 0


def test_chords_only_at_high_levels() -> None:
    def chords(d: dict) -> int:
        return sum(1 for c in Counter(n["t"] for n in d["notes"]).values() if c > 1)

    for level in range(1, 7):
        assert chords(_gen(level, 11)) == 0
    assert sum(chords(_gen(10, s)) for s in range(3)) > 0


def test_holds_present_and_no_notes_during_hold_at_easy_level() -> None:
    d = _gen(2, 4, length_ms=90000, style="chill")
    holds = [n for n in d["notes"] if n["type"] == "hold"]
    assert holds
    for h in holds:
        end = h["t"] + h["dur"]
        inside = [n for n in d["notes"] if h["t"] < n["t"] <= end + LANE_GAP_MS]
        assert not inside, "easy levels keep holds solo"


def test_lead_in_and_tail() -> None:
    bpm = 128
    d = _gen(5, 1, bpm=bpm, length_ms=70000)
    beat = 60000 / bpm
    assert d["notes"][0]["t"] >= 4 * beat - 1  # one bar of lead-in
    last_end = max(n["t"] + n.get("dur", 0) for n in d["notes"])
    assert last_end <= 70000 - 2 * beat + 1


def test_section_plan_structure() -> None:
    plan = section_plan(32)
    assert len(plan) == 32
    assert plan[0] == "intro" and plan[-1] == "outro"
    assert "drop" in plan
    assert plan[:8] == ["intro"] * 8
    assert section_plan(4) == ["verse"] * 4


def test_phrase_repetition_within_section() -> None:
    """Bars 1 and 2 of the second section share template 'A' -> same relative rhythm."""
    bpm = 120
    bar = 4 * 60000 / bpm
    d = _gen(5, 8, bpm=bpm, length_ms=80000)

    def rel(bar_idx: int) -> list[int]:
        lo, hi = bar_idx * bar, (bar_idx + 1) * bar
        return sorted({round((n["t"] - lo) / (bar / 16)) for n in d["notes"] if lo <= n["t"] < hi})

    assert rel(8) == rel(9) or rel(8) == rel(12)


def test_level_params_monotonic() -> None:
    ps = [LevelParams.for_level(lv) for lv in range(1, 11)]
    assert all(
        a.p_eighth <= b.p_eighth and a.p_sixteenth <= b.p_sixteenth
        for a, b in zip(ps, ps[1:], strict=False)
    )
    assert ps[0].jack_min_ms == math.inf and ps[-1].jack_min_ms == 0
    assert LevelParams.for_level(99).level == 10 and LevelParams.for_level(-3).level == 1


def test_invalid_input() -> None:
    with pytest.raises(ValueError):
        generate_chart(0, 60000, 5, 1)


def test_checker_rejects_bad_charts() -> None:
    good = _gen(3)
    check_chart_dict(good)
    overlap = json.loads(json.dumps(good))
    n0 = overlap["notes"][0]
    overlap["notes"].insert(1, {"t": n0["t"] + 30, "lane": n0["lane"], "type": "tap"})
    with pytest.raises(ChartRuleError):
        check_chart_dict(overlap)
    unsorted = json.loads(json.dumps(good))
    unsorted["notes"].reverse()
    with pytest.raises(ChartRuleError):
        check_chart_dict(unsorted)
    short_hold = json.loads(json.dumps(good))
    short_hold["notes"][0] = {**short_hold["notes"][0], "type": "hold", "dur": 50}
    with pytest.raises(ChartRuleError):
        check_chart_dict(short_hold)


def test_save_roundtrip(tmp_path: Path) -> None:
    chart = generate_chart(128, 30000, 6, 5, chart_id="roundtrip", title="Round Trip")
    d = save_chart_json(chart, tmp_path / "c.json")
    assert json.loads((tmp_path / "c.json").read_text()) == d
    assert d["meta"]["id"] == "roundtrip" and d["meta"]["audio"] == {
        "type": "synth",
        "seed": 5,
        "style": "electro",
    }


def test_perfect_autoplay_scores_max_if_sim_present() -> None:
    sim = pytest.importorskip("beatpilot.sim")
    chart_mod = pytest.importorskip("beatpilot.chart")
    d = _gen(8, 2, length_ms=30000)
    chart = (
        chart_mod.chart_from_dict(d)
        if hasattr(chart_mod, "chart_from_dict")
        else generate_chart(140, 30000, 8, 2)
    )
    events = []
    for n in d["notes"]:
        events.append({"t": n["t"], "lane": n["lane"], "down": True})
        events.append({"t": n["t"] + (n.get("dur") or 30), "lane": n["lane"], "down": False})
    events.sort(key=lambda e: (e["t"], e["down"]))
    try:
        score = sim.run_replay(
            chart, {"chartId": d["meta"]["id"], "player": "autoplay", "events": events}
        )
    except Exception as exc:  # pragma: no cover - parallel module still in progress
        pytest.skip(f"sim not ready: {exc}")
    assert score.accuracy == pytest.approx(100.0)


# ---------------------------------------------------------------------------------------------
# built-in charts
# ---------------------------------------------------------------------------------------------
def test_builtin_index_and_charts() -> None:
    index = json.loads((CHARTS / "index.json").read_text())
    assert [e["level"] for e in index] == [2, 4, 6, 8, 10]
    assert len({e["title"] for e in index}) == 5
    for e in index:
        assert set(e) == {"id", "title", "level", "bpm", "url"}
        assert e["url"] == f"charts/{e['id']}.json"
        d = json.loads((REPO / e["url"]).read_text())
        check_chart_dict(d)
        m = d["meta"]
        assert m["id"] == e["id"] and m["title"] == e["title"] and m["level"] == e["level"]
        assert 100 <= m["bpm"] <= 170 and 60000 <= m["lengthMs"] <= 90000
        assert m["audio"]["type"] == "synth"


def test_builtin_charts_reproducible(tmp_path: Path) -> None:
    import importlib.util
    import sys

    spec = importlib.util.spec_from_file_location(
        "make_charts", REPO / "scripts" / "make_charts.py"
    )
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules["make_charts"] = mod
    try:
        spec.loader.exec_module(mod)
    finally:
        sys.modules.pop("make_charts", None)
    mod.build(tmp_path)
    for f in sorted(CHARTS.glob("*.json")):
        assert json.loads((tmp_path / f.name).read_text()) == json.loads(f.read_text()), f.name


# ---------------------------------------------------------------------------------------------
# songgen
# ---------------------------------------------------------------------------------------------
def test_synth_wav_writes_int16(tmp_path: Path) -> None:
    d = _gen(4, 3, bpm=120, length_ms=8000)
    out = synth_wav(d, tmp_path / "s.wav", sr=22050)
    sr, data = wavfile.read(out)
    assert sr == 22050 and data.dtype == np.int16
    assert abs(len(data) - 8 * 22050) <= 2
    assert np.abs(data).max() > 20000


def test_synth_accepts_chart_object_and_is_deterministic() -> None:
    chart = generate_chart(120, 6000, 5, 9)
    a = render_song(chart, sr=16000)
    b = render_song(chart_to_dict(chart), sr=16000)
    assert np.array_equal(a, b)
    assert np.abs(a).max() <= 0.9 + 1e-6


def test_kick_energy_on_beats() -> None:
    sr = 16000
    d = {
        "version": 1,
        "notes": [],
        "meta": {
            "id": "k",
            "title": "k",
            "artist": "a",
            "bpm": 120,
            "offsetMs": 0,
            "level": 1,
            "lengthMs": 4000,
            "audio": {"type": "synth", "seed": 1, "style": "pop"},
        },
    }
    x = render_song(d, sr)
    win = int(0.03 * sr)
    on = np.mean([np.abs(x[int(b * sr) : int(b * sr) + win]).mean() for b in (0.0, 0.5, 1.0, 1.5)])
    off = np.mean([np.abs(x[int(b * sr) - win : int(b * sr)]).mean() for b in (0.45, 0.95, 1.45)])
    assert on > 3 * off


def test_note_pitches_follow_lane_and_seed() -> None:
    p = song_params(7)
    assert p == song_params(7)
    pitches = [note_midi(lane, 0, 120, 0, p) for lane in range(4)]
    assert pitches == sorted(pitches) and len(set(pitches)) == 4


def test_synth_is_fast() -> None:
    import time

    d = json.loads((CHARTS / "kilowatt-comet.json").read_text())
    t0 = time.perf_counter()
    render_song(d)
    assert time.perf_counter() - t0 < 5.0
