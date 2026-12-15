"""Pixel-exact tests for beatpilot.render (SPEC §5)."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from beatpilot import render as R

RULES_PATH = Path(__file__).resolve().parents[2] / "spec" / "rules.json"


@dataclass
class FakeNote:
    t: int
    lane: int
    type: str = "tap"
    dur: int = 0


@dataclass
class FakeState:
    note: FakeNote
    head: Any = None
    tail: Any = None
    holding: bool = False


def px(img: np.ndarray, x: int, y: int) -> tuple[int, int, int]:
    return tuple(int(v) for v in img[y, x])


def test_constants_match_rules_json() -> None:
    pf = json.loads(RULES_PATH.read_text())["playfield"]
    assert (R.WIDTH, R.HEIGHT) == (pf["width"], pf["height"])
    assert R.BG_BGR == R.hex_to_bgr(pf["background"])
    assert R.SEPARATOR_BGR == R.hex_to_bgr(pf["separatorColor"])
    assert R.JUDGE_BGR == R.hex_to_bgr(pf["judgeColor"])
    assert R.JUDGE_Y == pf["judgeY"] and R.JUDGE_THICKNESS == pf["judgeThickness"]
    assert (R.LANE_X0, R.LANE_WIDTH) == (pf["laneX0"], pf["laneWidth"])
    assert (R.NOTE_WIDTH, R.NOTE_HEIGHT, R.HOLD_WIDTH) == (
        pf["noteWidth"],
        pf["noteHeight"],
        pf["holdWidth"],
    )
    assert R.HOLD_ALPHA == pf["holdAlpha"]
    assert R.NOTE_BGR == tuple(R.hex_to_bgr(c) for c in pf["noteColors"])
    assert R.DEFAULT_SPEED == pf["defaultSpeed"] and R.EFFECTS_MIN_Y == pf["effectsMinY"]


def test_hex_and_blend() -> None:
    assert R.hex_to_bgr("#ff4d6d") == (0x6D, 0x4D, 0xFF)
    assert R.BG_BGR == (26, 15, 11)
    # 0.45*240 + 0.55*26 = 122.3 -> 122 ; 0.45*201+0.55*15 = 98.7 -> 99 ;
    # 0.45*76+0.55*11 = 40.25 -> 40
    assert R.HOLD_BGR[0] == (122, 99, 40)
    assert R.HOLD_BGR[1] == R.HOLD_BGR[2] and R.HOLD_BGR[0] == R.HOLD_BGR[3]
    with pytest.raises(ValueError):
        R.hex_to_bgr("#fff")


def test_round_half_up() -> None:
    assert R.round_half_up(2.5) == 3
    assert R.round_half_up(-2.5) == -2
    assert R.round_half_up(2.4999) == 2


def test_empty_frame_static_layer() -> None:
    img = R.render_frame([], now=0)
    assert img.shape == (720, 480, 3) and img.dtype == np.uint8
    assert px(img, 0, 0) == R.BG_BGR
    assert px(img, 120, 300) == R.BG_BGR
    for b in (80, 160, 240, 320, 400):
        assert px(img, b - 1, 100) == R.SEPARATOR_BGR
        assert px(img, b, 100) == R.SEPARATOR_BGR
        assert px(img, b - 2, 100) == R.BG_BGR
        assert px(img, b + 1, 100) == R.BG_BGR
    # judge line rows 610..613 inside lanes only
    for y in (610, 613):
        assert px(img, 120, y) == R.JUDGE_BGR
        assert px(img, 80, y) == R.JUDGE_BGR and px(img, 399, y) == R.JUDGE_BGR
    assert px(img, 120, 609) == R.BG_BGR and px(img, 120, 614) == R.BG_BGR
    assert px(img, 79 - 1, 611) == R.BG_BGR and px(img, 400 + 1, 611) == R.BG_BGR


def test_frames_are_independent_copies() -> None:
    a = R.render_frame([FakeState(FakeNote(1000, 0))], now=1000)
    b = R.render_frame([], now=1000)
    assert not np.array_equal(a, b)
    assert np.array_equal(b, R.render_frame([], now=0))
    assert not R.background().flags.writeable


def test_tap_note_at_judge_time() -> None:
    img = R.render_frame([FakeState(FakeNote(t=1000, lane=1))], now=1000)
    # rows [594, 612), cols [164, 236); rows 610,611 overdrawn by the judge line
    assert px(img, 164, 594) == R.NOTE_BGR[1]
    assert px(img, 235, 609) == R.NOTE_BGR[1]
    assert px(img, 200, 593) == R.BG_BGR
    assert px(img, 163, 600) == R.BG_BGR and px(img, 236, 600) == R.BG_BGR
    assert px(img, 200, 611) == R.JUDGE_BGR


def test_tap_note_position_and_rounding() -> None:
    # t - now = 500 -> y_bottom = 612 - 300 = 312 -> rows [294, 312)
    img = R.render_frame([FakeNote(t=500, lane=0)], now=0)
    assert px(img, 84, 294) == R.NOTE_BGR[0]
    assert px(img, 155, 311) == R.NOTE_BGR[0]
    assert px(img, 84, 293) == R.BG_BGR and px(img, 84, 312) == R.BG_BGR
    # half-pixel tie: y_bottom = 612 - 2.5*1 = 609.5 -> 610 -> rows [592, 610)
    img = R.render_frame([FakeNote(t=10, lane=3)], now=7.5, speed=1.0)
    assert px(img, 330, 592) == R.NOTE_BGR[3] and px(img, 330, 591) == R.BG_BGR
    # 609.4 -> 609 -> rows [591, 609)
    img = R.render_frame([FakeNote(t=10, lane=3)], now=7.4, speed=1.0)
    assert px(img, 330, 591) == R.NOTE_BGR[3] and px(img, 330, 609) == R.BG_BGR


def test_clipping_top_and_offscreen() -> None:
    # y_bottom = 612 - 1010*0.6 = 6 -> rows [-12, 6) clipped to [0, 6)
    img = R.render_frame([FakeNote(t=1010, lane=2)], now=0)
    assert px(img, 280, 0) == R.NOTE_BGR[2] and px(img, 280, 5) == R.NOTE_BGR[2]
    assert px(img, 280, 6) == R.BG_BGR
    # far in the future: nothing drawn
    empty = R.render_frame([], now=0)
    assert np.array_equal(R.render_frame([FakeNote(t=5000, lane=2)], now=0), empty)
    # far in the past (below canvas): nothing drawn
    assert np.array_equal(R.render_frame([FakeNote(t=0, lane=2)], now=5000), empty)


def test_judged_tap_not_drawn() -> None:
    s = FakeState(FakeNote(1000, 1), head="PERFECT")
    assert np.array_equal(R.render_frame([s], now=1000), R.render_frame([], now=1000))


def test_hold_unjudged_body_and_head() -> None:
    # head t=1000 at now=500 -> yb 312; tail t=1500 -> yb 12
    s = FakeState(FakeNote(1000, 0, "hold", 500))
    img = R.render_frame([s], now=500)
    hb = R.HOLD_BGR[0]
    assert px(img, 96, 12) == hb and px(img, 143, 12) == hb  # body cols [96,144)
    assert px(img, 96, 11) == R.BG_BGR
    assert px(img, 95, 100) == R.BG_BGR and px(img, 144, 100) == R.BG_BGR
    assert px(img, 120, 293) == hb  # body just above head
    assert px(img, 84, 293) == R.BG_BGR  # outside body width
    assert px(img, 84, 294) == R.NOTE_BGR[0] and px(img, 120, 311) == R.NOTE_BGR[0]
    assert px(img, 120, 312) == R.BG_BGR


def test_hold_holding_draws_body_from_judge_line() -> None:
    s = FakeState(FakeNote(1000, 1, "hold", 500), head="PERFECT", holding=True)
    img = R.render_frame([s], now=1200)  # tail yb = 612 - 300*0.6 = 432
    hb = R.HOLD_BGR[1]
    assert px(img, 200, 432) == hb and px(img, 200, 609) == hb
    assert px(img, 200, 431) == R.BG_BGR
    assert px(img, 200, 610) == R.JUDGE_BGR
    assert px(img, 200, 614) == R.BG_BGR
    assert px(img, 170, 600) == R.BG_BGR  # no head drawn


def test_hold_finished_or_released_not_drawn() -> None:
    empty = R.render_frame([], now=1200)
    done = FakeState(FakeNote(1000, 1, "hold", 500), head="PERFECT", tail="PERFECT")
    broken = FakeState(FakeNote(1000, 1, "hold", 500), head="GREAT", tail="MISS", holding=False)
    missed = FakeState(FakeNote(1000, 1, "hold", 500), head="MISS", tail="MISS")
    for s in (done, broken, missed):
        assert np.array_equal(R.render_frame([s], now=1200), empty)


def test_miss_head_hold_never_drawn_even_if_holding() -> None:
    """PARITY finding 1: a MISS head is never drawn, even with ``holding=True`` (TS parity)."""
    empty = R.render_frame([], now=2000)
    # Scene ``informational_miss_head_holding``: lane 0, t=1900, dur=400, now=2000.
    for tail in (None, "MISS"):
        s = FakeState(FakeNote(1900, 0, "hold", 400), head="MISS", tail=tail, holding=True)
        img = R.render_frame([s], now=2000)
        assert np.array_equal(img, empty)
        assert px(img, 96, 432) == R.BG_BGR
    # Same state with a non-MISS head still draws the active body.
    ok = FakeState(FakeNote(1900, 0, "hold", 400), head="GOOD", holding=True)
    assert px(R.render_frame([ok], now=2000), 96, 432) == R.HOLD_BGR[0]


def test_heads_drawn_over_bodies_regardless_of_order() -> None:
    # body covers y 12..? at now=1500 -> head yb 312
    hold = FakeState(FakeNote(2000, 0, "hold", 1000))
    tap_other = FakeState(FakeNote(1500, 0))
    a = R.render_frame([hold, tap_other], now=1500)
    b = R.render_frame([tap_other, hold], now=1500)
    assert np.array_equal(a, b)


def test_pressed_highlight_only_in_effects_area() -> None:
    img = R.render_frame([], now=0, pressed=[True, False, False, True])
    hl = R.HIGHLIGHT_BGR[0]
    assert px(img, 81, 640) == hl and px(img, 158, 719) == hl
    assert px(img, 120, 639) == R.BG_BGR
    assert px(img, 80, 700) == R.SEPARATOR_BGR and px(img, 159, 700) == R.SEPARATOR_BGR
    assert px(img, 200, 700) == R.BG_BGR
    assert px(img, 360, 700) == R.HIGHLIGHT_BGR[3]
    # nothing changes above the effects area
    base = R.render_frame([], now=0)
    assert np.array_equal(img[:640], base[:640])


def test_note_area_contains_only_lane_and_note_colors() -> None:
    states = [
        FakeState(FakeNote(1000, 0, "hold", 400)),
        FakeState(FakeNote(1100, 1)),
        FakeState(FakeNote(900, 2), head="GOOD"),
        FakeState(FakeNote(800, 3, "hold", 600), head="PERFECT", holding=True),
    ]
    img = R.render_frame(states, now=900, pressed=[True] * 4)
    allowed = {R.BG_BGR, R.SEPARATOR_BGR, *R.NOTE_BGR, *R.HOLD_BGR}
    colors = {tuple(int(v) for v in c) for c in np.unique(img[:600].reshape(-1, 3), axis=0)}
    assert colors <= allowed


def test_save_gif(tmp_path: Path) -> None:
    frames = [R.render_frame([FakeNote(1000, i % 4)], now=600 + 20 * i) for i in range(6)]
    out = R.save_gif(frames, tmp_path / "sub" / "clip.gif", fps=20)
    assert out.exists() and out.stat().st_size > 0
    with pytest.raises(ValueError):
        R.save_gif([], tmp_path / "x.gif")


def test_save_gif_mp4_fallback(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import builtins

    real_import = builtins.__import__

    def fake_import(name: str, *a: Any, **k: Any) -> Any:
        if name.startswith("imageio"):
            raise ImportError("no imageio")
        return real_import(name, *a, **k)

    monkeypatch.setattr(builtins, "__import__", fake_import)
    frames = [R.render_frame([], now=0)] * 3
    out = R.save_gif(frames, tmp_path / "clip.gif", fps=10)
    assert out.suffix == ".mp4" and out.exists() and out.stat().st_size > 0
