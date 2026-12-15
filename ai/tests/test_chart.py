"""Tests for beatpilot.rules and beatpilot.chart."""

from __future__ import annotations

import copy
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from beatpilot.chart import (
    Chart,
    ChartError,
    Note,
    chart_to_dict,
    load_chart,
    save_chart,
    validate_chart,
)
from beatpilot.rules import RULES, Rules, find_rules_path, judge_delta, load_rules, rank, repo_root

AI_DIR = Path(__file__).resolve().parents[1]


def make_doc(notes: list[dict] | None = None, **meta_over: object) -> dict:
    meta = {
        "id": "test",
        "title": "Test",
        "artist": "BeatPilot Synth",
        "bpm": 120,
        "offsetMs": 0,
        "level": 3,
        "lengthMs": 10000,
        "audio": {"type": "synth", "seed": 1, "style": "electro"},
    }
    meta.update(meta_over)
    return {
        "version": 1,
        "meta": meta,
        "notes": notes
        if notes is not None
        else [
            {"t": 1000, "lane": 0, "type": "tap"},
            {"t": 1000, "lane": 3, "type": "tap"},
            {"t": 1500, "lane": 2, "type": "hold", "dur": 400},
        ],
    }


# ---------------------------------------------------------------- rules
def test_rules_values() -> None:
    assert RULES.lanes == 4
    assert dict(RULES.windows) == {"PERFECT": 35, "GREAT": 70, "GOOD": 110}
    assert RULES.weights["MISS"] == 0.0 and RULES.weights["GREAT"] == 0.7
    assert RULES.good_window == 110
    assert RULES.hold_release_tolerance == 110
    assert RULES.min_hold_dur == 100 and RULES.lane_gap_ms == 60
    assert RULES.playfield["judgeY"] == 612
    assert RULES["windows"]["GOOD"] == 110  # dict-style access
    assert RULES.get("missing", 5) == 5


def test_rules_immutable() -> None:
    with pytest.raises(TypeError):
        RULES.windows["GOOD"] = 1  # type: ignore[index]
    with pytest.raises(AttributeError):  # dataclasses.FrozenInstanceError
        RULES.lanes = 5  # type: ignore[misc]


def test_rules_path_resolution(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    p = find_rules_path()
    assert p.name == "rules.json" and p.parent.name == "spec"
    assert (repo_root() / "spec" / "rules.json") == p
    monkeypatch.chdir(tmp_path)
    assert find_rules_path() == p
    custom = tmp_path / "r.json"
    raw = json.loads(p.read_text())
    raw["windows"]["GOOD"] = 120
    custom.write_text(json.dumps(raw))
    monkeypatch.setenv("BEATPILOT_RULES", str(custom))
    assert find_rules_path() == custom.resolve()
    assert load_rules().good_window == 120
    monkeypatch.setenv("BEATPILOT_RULES", str(tmp_path / "nope.json"))
    with pytest.raises(FileNotFoundError):
        find_rules_path()


def test_rules_import_from_other_cwd(tmp_path: Path) -> None:
    env = dict(os.environ, PYTHONPATH=str(AI_DIR))
    env.pop("BEATPILOT_RULES", None)
    r = subprocess.run(
        [sys.executable, "-c", "from beatpilot.rules import RULES; print(RULES.lanes)"],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    assert r.stdout.strip() == "4"


@pytest.mark.parametrize(
    "d,exp",
    [
        (0, "PERFECT"),
        (35, "PERFECT"),
        (-35, "PERFECT"),
        (35.0001, "GREAT"),
        (36, "GREAT"),
        (70, "GREAT"),
        (-70, "GREAT"),
        (71, "GOOD"),
        (110, "GOOD"),
        (-110, "GOOD"),
        (110.0001, None),
        (111, None),
        (-111, None),
    ],
)
def test_judge_delta(d: float, exp: str | None) -> None:
    assert judge_delta(d) == exp


@pytest.mark.parametrize(
    "acc,exp",
    [
        (100, "S"),
        (95, "S"),
        (94.99, "A"),
        (90, "A"),
        (89.9, "B"),
        (80, "B"),
        (79.99, "C"),
        (70, "C"),
        (69.99, "D"),
        (0, "D"),
    ],
)
def test_rank(acc: float, exp: str) -> None:
    assert rank(acc) == exp


def test_rules_from_dict_roundtrip() -> None:
    r = Rules.from_dict(json.loads(find_rules_path().read_text()))
    assert r.ranks[0] == ("S", 95.0)
    assert r.default_keys == ("KeyD", "KeyF", "KeyJ", "KeyK")


# ---------------------------------------------------------------- chart parse
def test_validate_ok() -> None:
    c = validate_chart(make_doc())
    assert isinstance(c, Chart) and c.version == 1 and c.id == "test"
    assert c.notes[0] == Note(1000, 0, "tap", 0)
    assert c.notes[2] == Note(1500, 2, "hold", 400)
    assert c.notes[2].is_hold and c.notes[2].end == 1900 and c.notes[0].end == 1000
    assert c.total_judgments == 4
    assert c.duration_ms == 1900


def test_empty_chart_rejected() -> None:
    with pytest.raises(ChartError, match="no notes") as ei:
        validate_chart(make_doc(notes=[]))
    assert ei.value.path == "notes"
    assert Chart(meta={}).duration_ms == 0  # an in-memory empty chart is still well-defined


def test_error_path_attribute() -> None:
    with pytest.raises(ChartError) as ei:
        validate_chart(make_doc(bpm=float("nan")))
    assert ei.value.path == "meta.bpm"
    assert str(ei.value) == "meta.bpm: expected a finite number, got NaN"
    with pytest.raises(ChartError) as ei:
        validate_chart(make_doc(id="Bad Id"))
    assert str(ei.value) == 'meta.id: must be a lowercase slug (a-z, 0-9, "-", "_"), got "Bad Id"'


def test_integral_float_accepted() -> None:
    c = validate_chart(make_doc(notes=[{"t": 100.0, "lane": 1.0, "type": "hold", "dur": 200.0}]))
    assert c.notes[0] == Note(100, 1, "hold", 200)
    assert isinstance(c.notes[0].t, int)


def test_file_audio_ok() -> None:
    validate_chart(make_doc(audio={"type": "file", "src": "song.ogg"}))


BAD_CASES: list[tuple[str, object]] = [
    ("version", lambda d: d.update(version=2)),
    ("version", lambda d: d.update(version=True)),
    ("version", lambda d: d.pop("version")),
    ("meta", lambda d: d.update(meta=[])),
    ("meta.title", lambda d: d["meta"].pop("title")),
    ("meta.bpm", lambda d: d["meta"].update(bpm="fast")),
    ("meta.bpm", lambda d: d["meta"].update(bpm=0)),
    ("meta.level", lambda d: d["meta"].update(level=True)),
    ("meta.id", lambda d: d["meta"].update(id="")),
    ("meta.lengthMs", lambda d: d["meta"].update(lengthMs=-1)),
    ("meta.audio", lambda d: d["meta"].update(audio={"type": "mp3"})),
    ("meta.audio.seed", lambda d: d["meta"].update(audio={"type": "synth", "style": "x"})),
    ("meta.audio.style", lambda d: d["meta"].update(audio={"type": "synth", "seed": 1})),
    ("meta.audio.src", lambda d: d["meta"].update(audio={"type": "file"})),
    ("notes: expected an array", lambda d: d.update(notes={})),
    ("notes[0]: expected an object", lambda d: d.update(notes=[5])),
    ("notes[0].t", lambda d: d["notes"][0].update(t=-1)),
    ("notes[0].t", lambda d: d["notes"][0].update(t=1.5)),
    ("notes[0].t", lambda d: d["notes"][0].pop("t")),
    ("notes[0].lane", lambda d: d["notes"][0].update(lane=4)),
    ("notes[0].lane", lambda d: d["notes"][0].update(lane=-1)),
    ("notes[0].lane", lambda d: d["notes"][0].update(lane=True)),
    ("notes[0].type", lambda d: d["notes"][0].update(type="slide")),
    ("notes[0].dur: tap notes must not have a duration", lambda d: d["notes"][0].update(dur=50)),
    ("notes[0].dur", lambda d: d["notes"][0].update(dur=None)),
    ("meta.id", lambda d: d["meta"].update(id="Test")),
    ("meta.bpm", lambda d: d["meta"].update(bpm=float("inf"))),
    ("meta.level", lambda d: d["meta"].update(level=21)),
    ("meta.title", lambda d: d["meta"].update(title=" ")),
    ("notes: chart has no notes", lambda d: d.update(notes=[])),
    ("notes[2].dur", lambda d: d["notes"][2].update(dur=99)),
    ("notes[2].dur", lambda d: d["notes"][2].pop("dur")),
    ("sorted", lambda d: d.update(notes=list(reversed(d["notes"])))),
    (
        "sorted",
        lambda d: d.update(
            notes=[{"t": 5, "lane": 2, "type": "tap"}, {"t": 5, "lane": 1, "type": "tap"}]
        ),
    ),
    (
        "notes[1]: overlaps notes[0]",
        lambda d: d.update(
            notes=[{"t": 5, "lane": 1, "type": "tap"}, {"t": 5, "lane": 1, "type": "tap"}]
        ),
    ),
]


@pytest.mark.parametrize("needle,mutate", BAD_CASES)
def test_validate_errors(needle: str, mutate) -> None:  # type: ignore[no-untyped-def]
    d = copy.deepcopy(make_doc())
    mutate(d)
    with pytest.raises(ChartError) as ei:
        validate_chart(d)
    assert needle in str(ei.value)


def test_not_a_mapping() -> None:
    with pytest.raises(ChartError):
        validate_chart([])  # type: ignore[arg-type]


def test_lane_gap_boundaries() -> None:
    # tap -> next must be > t + 60
    with pytest.raises(ChartError, match="overlaps"):
        validate_chart(
            make_doc(
                notes=[{"t": 0, "lane": 0, "type": "tap"}, {"t": 60, "lane": 0, "type": "tap"}]
            )
        )
    validate_chart(
        make_doc(notes=[{"t": 0, "lane": 0, "type": "tap"}, {"t": 61, "lane": 0, "type": "tap"}])
    )
    # hold -> next must be > t + dur + 60
    hold = {"t": 0, "lane": 1, "type": "hold", "dur": 200}
    with pytest.raises(ChartError, match="overlaps"):
        validate_chart(make_doc(notes=[hold, {"t": 260, "lane": 1, "type": "tap"}]))
    validate_chart(make_doc(notes=[hold, {"t": 261, "lane": 1, "type": "tap"}]))
    # other lanes are independent; gap measured to last note in the same lane
    validate_chart(
        make_doc(
            notes=[hold, {"t": 100, "lane": 0, "type": "tap"}, {"t": 261, "lane": 1, "type": "tap"}]
        )
    )
    with pytest.raises(ChartError, match="overlaps"):
        validate_chart(
            make_doc(
                notes=[
                    hold,
                    {"t": 100, "lane": 0, "type": "tap"},
                    {"t": 250, "lane": 1, "type": "tap"},
                ]
            )
        )


# ---------------------------------------------------------------- io
def test_save_load_roundtrip(tmp_path: Path) -> None:
    c = validate_chart(make_doc())
    p = tmp_path / "sub" / "c.json"
    save_chart(c, p)
    c2 = load_chart(p)
    assert c2 == c
    assert json.loads(p.read_text()) == chart_to_dict(c) == make_doc()
    assert c.to_dict() == make_doc()


def test_save_empty(tmp_path: Path) -> None:
    c = Chart(meta=make_doc()["meta"], notes=[])
    with pytest.raises(ChartError, match="no notes"):
        save_chart(c, tmp_path / "e.json")
    save_chart(c, tmp_path / "e.json", validate=False)
    assert json.loads((tmp_path / "e.json").read_text())["notes"] == []


def test_save_invalid_raises(tmp_path: Path) -> None:
    c = Chart(meta=make_doc()["meta"], notes=[Note(10, 0), Note(5, 0)])
    with pytest.raises(ChartError):
        save_chart(c, tmp_path / "x.json")
    save_chart(c, tmp_path / "x.json", validate=False)
    assert (tmp_path / "x.json").exists()


def test_load_bad_json(tmp_path: Path) -> None:
    p = tmp_path / "bad.json"
    p.write_text("{nope")
    with pytest.raises(ChartError, match="invalid JSON"):
        load_chart(p)


def test_builtin_charts_valid() -> None:
    """Any chart shipped in charts/ must validate (skips when none exist yet)."""
    charts = [p for p in (repo_root() / "charts").glob("*.json") if p.name != "index.json"]
    for p in charts:
        load_chart(p)
