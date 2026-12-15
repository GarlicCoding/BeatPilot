"""Tests for the pixel-only vision agent (module P5)."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pytest

from beatpilot.agents.vision import (
    Detection,
    PlayfieldGeometry,
    VisionAgent,
    detect_frame,
    detect_lane,
    draw_overlay,
    main,
    run_episode,
)

render = pytest.importorskip("beatpilot.render")
render_frame = render.render_frame

GEOM = PlayfieldGeometry.from_rules()
RULES_PATH = Path(__file__).resolve().parents[2] / "spec" / "rules.json"


@dataclass
class _Note:
    """Minimal plain note accepted by ``render_frame`` (treated as unjudged)."""

    t: float
    lane: int
    type: str = "tap"
    dur: int = 0


def _frame(notes: list[_Note], now: float, speed: float = 0.6) -> np.ndarray:
    return render_frame(notes, now, speed=speed)


# ----------------------------------------------------------------------------- geometry
def test_geometry_matches_rules_and_renderer() -> None:
    pf = json.loads(RULES_PATH.read_text())["playfield"]
    assert GEOM.judge_y == pf["judgeY"]
    assert GEOM.note_width == pf["noteWidth"] and GEOM.hold_width == pf["holdWidth"]
    assert GEOM.default_speed == pf["defaultSpeed"]
    for lane in range(4):
        assert GEOM.note_colors[lane] == render.NOTE_BGR[lane]
        hc = np.array(GEOM.hold_color(lane))
        assert np.abs(hc - np.array(render.HOLD_BGR[lane])).max() <= 1


def test_geometry_defaults_when_rules_missing(tmp_path: Path) -> None:
    g = PlayfieldGeometry.from_rules(tmp_path / "nope.json")
    assert g == PlayfieldGeometry()


# ---------------------------------------------------------------------------- detection
def test_detect_tap_position_and_lane() -> None:
    now = 1000.0
    notes = [_Note(t=1500, lane=2)]  # 500 ms ahead -> bottom at 612 - 300 = 312
    heads, bodies = detect_frame(_frame(notes, now), GEOM)
    assert bodies == []
    assert len(heads) == 1
    h = heads[0]
    assert h.lane == 2 and h.kind == "head" and not h.is_hold
    assert h.y_bottom == 312 and h.height == GEOM.note_height
    assert abs(h.width - GEOM.note_width) <= 4


def test_detect_hold_head_and_body() -> None:
    now = 0.0
    notes = [_Note(t=500, lane=0, type="hold", dur=400), _Note(t=300, lane=3)]
    heads, bodies = detect_frame(_frame(notes, now), GEOM)
    lane0 = [h for h in heads if h.lane == 0]
    lane3 = [h for h in heads if h.lane == 3]
    assert len(lane0) == 1 and lane0[0].is_hold
    assert len(lane3) == 1 and not lane3[0].is_hold
    assert len(bodies) == 1 and bodies[0].lane == 0
    body = bodies[0]
    assert abs(body.width - GEOM.hold_width) <= 4
    # body spans tail (t+dur) down to the head top
    assert body.y_top == round(612 - 900 * 0.6)
    assert body.y_bottom == lane0[0].y_top


def test_detect_lane_filters_by_lane() -> None:
    notes = [_Note(t=400, lane=1), _Note(t=600, lane=1), _Note(t=500, lane=2)]
    heads, _ = detect_lane(_frame(notes, 0.0), 1, GEOM)
    assert [h.lane for h in heads] == [1, 1]
    assert sorted(h.y_bottom for h in heads) == [round(612 - 600 * 0.6), round(612 - 400 * 0.6)]


def test_head_split_by_judge_line_is_merged() -> None:
    # bottom 8 px below the judge line: the judge line (drawn on top) cuts the head in two
    notes = [_Note(t=1000, lane=1)]
    now = 1000 + 8 / 0.6
    heads, _ = detect_frame(_frame(notes, now), GEOM)
    assert len(heads) == 1
    assert heads[0].y_bottom == 620


def test_detect_partially_offscreen_note() -> None:
    notes = [_Note(t=1015, lane=0)]  # bottom at y=3 -> clipped head
    heads, _ = detect_frame(_frame(notes, 0.0), GEOM)
    assert len(heads) == 1 and heads[0].clipped_top and heads[0].y_bottom == 3


def test_empty_frame_has_no_detections() -> None:
    heads, bodies = detect_frame(_frame([], 0.0), GEOM)
    assert heads == [] and bodies == []


def test_detection_dataclass_height() -> None:
    d = Detection(lane=0, kind="head", x=84, y_top=10, y_bottom=28, width=72)
    assert d.height == 18


# ------------------------------------------------------------------- tracking & timing
def _play_frames(
    agent: VisionAgent, notes: list[_Note], speed: float, fps: float, until: float
) -> list[tuple[float, list[bool]]]:
    out = []
    dt = 1000.0 / fps
    k = 0
    while k * dt <= until:
        now = k * dt
        out.append((now, list(agent.act(_frame(notes, now, speed), now))))
        k += 1
    return out


@pytest.mark.parametrize("speed", [0.25, 0.9, 1.3, 2.2])
def test_speed_is_estimated_from_tracking(speed: float) -> None:
    notes = [_Note(t=t, lane=i % 4) for i, t in enumerate(range(900, 2400, 150))]
    agent = VisionAgent()
    assert not agent.speed_estimated and agent.speed == pytest.approx(0.6)
    _play_frames(agent, notes, speed, 60, 1000)
    assert agent.speed_estimated
    assert agent.speed == pytest.approx(speed, rel=0.03)


def _press_times(log: list[tuple[float, list[bool]]], lane: int) -> list[float]:
    times, prev = [], False
    for now, keys in log:
        if keys[lane] and not prev:
            times.append(now)
        prev = keys[lane]
    return times


def test_tap_pressed_on_closest_frame_and_released() -> None:
    notes = [_Note(t=1203, lane=1)]
    log = _play_frames(VisionAgent(), notes, 0.6, 60, 1500)
    presses = _press_times(log, 1)
    assert len(presses) == 1
    assert abs(presses[0] - 1203) <= 1000 / 60 / 2 + 1e-6
    # released ~50 ms later
    down_frames = [now for now, keys in log if keys[1]]
    assert 30 <= down_frames[-1] - down_frames[0] <= 60
    assert not log[-1][1][1]


def test_latency_compensation_presses_early() -> None:
    notes = [_Note(t=1500, lane=0)]
    log = _play_frames(VisionAgent(latency_ms=50), notes, 0.6, 60, 1700)
    presses = _press_times(log, 0)
    assert len(presses) == 1 and abs(presses[0] - 1450) <= 1000 / 60 / 2 + 1e-6


def test_hold_kept_until_tail() -> None:
    notes = [_Note(t=800, lane=2, type="hold", dur=600)]
    agent = VisionAgent()
    dt = 1000 / 60
    k, log = 0, []
    while k * dt <= 1700:
        now = k * dt
        # emulate the renderer while the hold is active: head gone, body from the judge line up
        if any(keys[2] for _, keys in log[-1:]) and now >= 800:
            state = [_HeldState(notes[0])]
        else:
            state = [notes[0]] if now < 800 + 110 else []
        log.append((now, list(agent.act(render_frame(state, now), now))))
        k += 1
    presses = _press_times(log, 2)
    assert len(presses) == 1 and abs(presses[0] - 800) <= dt / 2 + 1e-6
    release = next(now for now, keys in log if now > presses[0] and not keys[2])
    # released before the tail but inside the hold-release tolerance (110 ms)
    assert 1400 - 110 <= release <= 1400 + dt


@dataclass
class _HeldState:
    """NoteState-like object of an active hold (head judged, still holding)."""

    note: _Note
    head: str = "PERFECT"
    tail: str | None = None
    holding: bool = True


def test_reset_clears_state() -> None:
    agent = VisionAgent()
    _play_frames(agent, [_Note(t=500, lane=0)], 0.9, 60, 300)
    assert agent.tracks
    agent.reset()
    assert agent.tracks == [] and not agent.speed_estimated and agent.pressed == [False] * 4


def test_overlay_draws_detections() -> None:
    agent = VisionAgent()
    frame = _frame([_Note(t=900, lane=0, type="hold", dur=300), _Note(t=700, lane=2)], 0.0)
    agent.act(frame, 0.0)
    over = draw_overlay(frame, agent, 0.0)
    assert over.shape == frame.shape and over.dtype == np.uint8
    assert not np.array_equal(over, frame)
    assert np.array_equal(
        frame, _frame([_Note(t=900, lane=0, type="hold", dur=300), _Note(t=700, lane=2)], 0.0)
    )  # input untouched


# ------------------------------------------------------------------ simulator integration
sim_mod = pytest.importorskip("beatpilot.sim")
chartgen = pytest.importorskip("beatpilot.chartgen")


@pytest.fixture(scope="module")
def hold_chart():
    chart = chartgen.generate_chart(160, 15000, 9, seed=3)
    assert any(n.type == "hold" for n in chart.notes)
    return chart


def test_episode_60fps_with_holds(hold_chart) -> None:
    sc = run_episode(hold_chart, fps=60)
    assert sc.accuracy >= 95.0
    assert sc.judged == sc.total


@pytest.mark.parametrize("fps,speed", [(30, 0.6), (60, 1.1)])
def test_episode_other_fps_and_unknown_speed(hold_chart, fps: int, speed: float) -> None:
    sc = run_episode(hold_chart, fps=fps, speed=speed)
    assert sc.accuracy >= 95.0


def test_episode_latency_compensation(hold_chart) -> None:
    sc = run_episode(hold_chart, fps=60, latency_ms=45, sim_latency_ms=45)
    assert sc.accuracy >= 95.0


def test_cli_prints_score_and_writes_gif(tmp_path: Path, capsys) -> None:
    from beatpilot.chart import save_chart

    chart = chartgen.generate_chart(120, 5000, 4, seed=1)
    path = tmp_path / "c.json"
    save_chart(chart, path)
    gif = tmp_path / "out.gif"
    assert main(["--chart", str(path), "--fps", "60", "--gif", str(gif)]) == 0
    out = capsys.readouterr().out
    assert "accuracy" in out and "score" in out and "PERFECT" in out
    assert gif.is_file() and gif.stat().st_size > 0


# ------------------------------------------------------------------- pixel-only guarantee
def test_agent_does_not_touch_chart_or_sim_internals() -> None:
    """The agent's decision path may only use frames, timestamps and static geometry."""
    import ast
    import inspect

    import beatpilot.agents.vision as vision

    tree = ast.parse(inspect.getsource(vision))
    # No module-level import of chart/sim/judge/render: those are only used by the runner.
    for node in tree.body:
        if isinstance(node, ast.ImportFrom | ast.Import):
            names = [node.module or ""] if isinstance(node, ast.ImportFrom) else []
            names += [a.name for a in node.names]
            assert not any(n.startswith("beatpilot") for n in names), names
    src = inspect.getsource(VisionAgent)
    for forbidden in (
        "Simulator",
        "JudgeEngine",
        "visible_notes",
        "load_chart",
        ".notes",
        "engine",
    ):
        assert forbidden not in src, forbidden
    params = list(inspect.signature(VisionAgent.act).parameters)
    assert params == ["self", "frame_bgr", "now_ms"]


# ----------------------------------------------------------------------------- PERF P1
def _reference_lane_masks(
    frame: np.ndarray, geom: PlayfieldGeometry, tol: int
) -> tuple[np.ndarray, np.ndarray]:
    """The pre-P1 implementation: ``cv2.inRange`` directly on the column-strided view."""
    import cv2

    from beatpilot.agents.vision import COL_STEP, NUM_LANES

    x0 = geom.lane_x(0)
    strip = frame[0 : geom.roi_bottom, x0 : x0 + NUM_LANES * geom.lane_width : COL_STEP]
    lw = geom.lane_width // COL_STEP
    head = np.zeros(strip.shape[:2], dtype=np.uint8)
    body = np.zeros(strip.shape[:2], dtype=np.uint8)
    for lane in range(NUM_LANES):
        sl = slice(lane * lw, (lane + 1) * lw)
        for out, color in ((head, geom.note_colors[lane]), (body, geom.hold_color(lane))):
            c = np.array(color, dtype=np.int16)
            lo = np.clip(c - tol, 0, 255).astype(np.uint8)
            hi = np.clip(c + tol, 0, 255).astype(np.uint8)
            out[:, sl] = cv2.inRange(strip, lo, hi)[:, sl]
    return head, body


def test_contiguous_strip_is_bit_identical_to_strided_view() -> None:
    from beatpilot.agents.vision import COL_STEP, _strip

    rng = np.random.default_rng(7)
    frame = rng.integers(0, 256, size=(720, 480, 3), dtype=np.uint8)
    strip = _strip(frame, GEOM)
    x0 = GEOM.lane_x(0)
    ref = frame[0 : GEOM.roi_bottom, x0 : x0 + 4 * GEOM.lane_width : COL_STEP]
    assert strip.flags["C_CONTIGUOUS"]
    assert strip.dtype == np.uint8 and strip.shape == ref.shape
    assert np.array_equal(strip, ref)
    # Width not a multiple of COL_STEP -> NumPy fallback, still identical.
    odd = PlayfieldGeometry(lane_width=78)
    x0 = odd.lane_x(0)
    ref = frame[0 : odd.roi_bottom, x0 : x0 + 4 * odd.lane_width : COL_STEP]
    assert np.array_equal(_strip(frame, odd), ref)


@pytest.mark.parametrize("tol", [0, 28, 60])
def test_lane_masks_identical_to_strided_reference(tol: int) -> None:
    from beatpilot.agents.vision import _lane_masks

    rng = np.random.default_rng(tol)
    frames = [rng.integers(0, 256, size=(720, 480, 3), dtype=np.uint8)]
    # Noise biased toward the note / hold colours so every mask has many hits.
    palette = np.array(
        list(GEOM.note_colors) + [GEOM.hold_color(i) for i in range(4)] + [GEOM.background],
        dtype=np.int16,
    )
    idx = rng.integers(0, len(palette), size=(720, 480))
    noisy = palette[idx] + rng.integers(-40, 41, size=(720, 480, 3))
    frames.append(np.clip(noisy, 0, 255).astype(np.uint8))
    notes = [
        _Note(1000 + 97 * k, k % 4, "hold" if k % 3 == 0 else "tap", 300 if k % 3 == 0 else 0)
        for k in range(24)
    ]
    frames += [_frame(notes, now) for now in (0.0, 733.3, 1500.0, 2210.5)]
    for frame in frames:
        head, body = _lane_masks(frame, GEOM, tol)
        ref_head, ref_body = _reference_lane_masks(frame, GEOM, tol)
        assert np.array_equal(head, ref_head)
        assert np.array_equal(body, ref_body)
    assert head.any() and body.any()  # the rendered frame really exercises both masks
