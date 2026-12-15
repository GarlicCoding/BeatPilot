"""Pixel-only computer-vision player for BeatPilot.

The :class:`VisionAgent` never looks at the chart or simulator internals. Each frame it receives a
BGR image (as produced by :func:`beatpilot.render.render_frame`, pixel layout per ``docs/SPEC.md``
section 5) plus the current song time in ms, and returns the desired key-down state of the four
lanes.

Pipeline (per frame)
--------------------
1. **Segmentation** - for every lane a region of interest (ROI) above the effects area is
   thresholded with :func:`cv2.inRange` twice: once for the opaque note-head colour and once for the
   45 %-alpha hold-body colour (premultiplied over the background).
2. **Detection** - :func:`cv2.connectedComponentsWithStats` finds blobs; note heads are the ~72 px
   wide blobs, hold bodies the ~48 px wide ones. Head fragments split by the judge line are merged.
   A head with a body blob directly above it is a hold head.
3. **Tracking** - detections are associated to tracks (greedy nearest neighbour on the predicted
   position). Frame-to-frame displacements give scroll-speed samples; the speed estimate is their
   median (robust to outliers), with the SPEC default used until enough samples exist.
4. **Prediction** - ``hit_time = now + (judge_y - y_bottom) / speed``.
5. **Scheduling** - a press is issued on the frame closest to ``hit_time - latency_ms``
   (frame-quantisation aware). Taps are released after ~50 ms; holds stay down until the top of the
   hold body (the tail) crosses the judge line.

:func:`draw_overlay` renders the detections for debugging / GIFs, and
``python -m beatpilot.agents.vision --chart charts/x.json`` plays a chart in the simulator and
prints the result.
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
from collections import deque
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import cv2
import numpy as np

__all__ = [
    "PlayfieldGeometry",
    "Detection",
    "Track",
    "VisionAgent",
    "detect_frame",
    "detect_lane",
    "draw_overlay",
    "main",
    "run_episode",
]

NUM_LANES = 4


def _hex_to_bgr(color: str) -> tuple[int, int, int]:
    """Convert ``#rrggbb`` to an OpenCV BGR tuple."""
    c = color.lstrip("#")
    r, g, b = int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)
    return (b, g, r)


def _find_rules_json() -> Path | None:
    """Locate ``spec/rules.json`` by walking up from this file."""
    for parent in Path(__file__).resolve().parents:
        cand = parent / "spec" / "rules.json"
        if cand.is_file():
            return cand
    return None


@dataclass(frozen=True)
class PlayfieldGeometry:
    """Static layout knowledge of the playfield (SPEC section 5). No per-song information."""

    width: int = 480
    height: int = 720
    background: tuple[int, int, int] = (26, 15, 11)
    lane_x0: int = 80
    lane_width: int = 80
    judge_y: int = 612
    judge_thickness: int = 4
    note_width: int = 72
    note_height: int = 18
    hold_width: int = 48
    hold_alpha: float = 0.45
    note_colors: tuple[tuple[int, int, int], ...] = (
        (240, 201, 76),
        (238, 250, 241),
        (238, 250, 241),
        (240, 201, 76),
    )
    default_speed: float = 0.6
    effects_min_y: int = 640

    @classmethod
    def from_rules(cls, path: str | Path | None = None) -> PlayfieldGeometry:
        """Build the geometry from ``spec/rules.json`` (falls back to defaults if missing)."""
        p = Path(path) if path is not None else _find_rules_json()
        if p is None or not p.is_file():
            return cls()
        pf = json.loads(p.read_text(encoding="utf-8")).get("playfield", {})
        d = cls()
        return cls(
            width=int(pf.get("width", d.width)),
            height=int(pf.get("height", d.height)),
            background=_hex_to_bgr(pf["background"]) if "background" in pf else d.background,
            lane_x0=int(pf.get("laneX0", d.lane_x0)),
            lane_width=int(pf.get("laneWidth", d.lane_width)),
            judge_y=int(pf.get("judgeY", d.judge_y)),
            judge_thickness=int(pf.get("judgeThickness", d.judge_thickness)),
            note_width=int(pf.get("noteWidth", d.note_width)),
            note_height=int(pf.get("noteHeight", d.note_height)),
            hold_width=int(pf.get("holdWidth", d.hold_width)),
            hold_alpha=float(pf.get("holdAlpha", d.hold_alpha)),
            note_colors=tuple(_hex_to_bgr(c) for c in pf["noteColors"])
            if "noteColors" in pf
            else d.note_colors,
            default_speed=float(pf.get("defaultSpeed", d.default_speed)),
            effects_min_y=int(pf.get("effectsMinY", d.effects_min_y)),
        )

    def lane_x(self, lane: int) -> int:
        """Left x of lane ``lane``."""
        return self.lane_x0 + self.lane_width * lane

    def hold_color(self, lane: int) -> tuple[int, int, int]:
        """Hold-body colour: note colour at ``hold_alpha`` premultiplied over the background."""
        a = self.hold_alpha
        nc = self.note_colors[lane]
        return tuple(int(round(a * nc[i] + (1.0 - a) * self.background[i])) for i in range(3))  # type: ignore[return-value]

    @property
    def roi_bottom(self) -> int:
        """Exclusive bottom row of the note-detection ROI (above the effects area)."""
        return self.effects_min_y - 2


@dataclass
class Detection:
    """A blob found in one lane of one frame (coordinates in full-frame pixels)."""

    lane: int
    kind: str  # "head" or "body"
    x: int
    y_top: int
    y_bottom: int  # exclusive bottom row (== note's bottom edge y)
    width: int
    is_hold: bool = False
    clipped_top: bool = False  # touches the top of the frame (may be partially off-screen)

    @property
    def height(self) -> int:
        return self.y_bottom - self.y_top


@dataclass
class Track:
    """A note head followed across frames."""

    track_id: int
    lane: int
    hit_time: float  # predicted time (ms) the bottom edge reaches the judge line
    last_y: float
    last_seen: float
    is_hold: bool = False
    tail_time: float | None = None  # predicted time the body top reaches the judge line
    fired: bool = False
    hits: int = 1
    first_y: float | None = None  # first clean (unoccluded) observation, for the speed baseline
    first_seen: float = 0.0


@dataclass
class _LaneState:
    down: bool = False
    press_time: float = 0.0
    holding_track: Track | None = None


def _components(mask: np.ndarray, min_area: int) -> list[tuple[int, int, int, int]]:
    """Return ``(x, y, w, h)`` boxes of connected components with area >= ``min_area``."""
    n, _labels, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    out: list[tuple[int, int, int, int]] = []
    for i in range(1, n):
        x, y, w, h, area = (int(v) for v in stats[i])
        if area >= min_area:
            out.append((x, y, w, h))
    return out


def _merge_vertical(
    boxes: list[tuple[int, int, int, int]], gap: int
) -> list[tuple[int, int, int, int]]:
    """Merge boxes whose vertical extents are separated by at most ``gap`` rows."""
    boxes = sorted(boxes, key=lambda b: b[1])
    merged: list[list[int]] = []
    for x, y, w, h in boxes:
        if merged and y - (merged[-1][1] + merged[-1][3]) <= gap:
            m = merged[-1]
            x1, y1 = min(m[0], x), m[1]
            x2, y2 = max(m[0] + m[2], x + w), max(m[1] + m[3], y + h)
            merged[-1] = [x1, y1, x2 - x1, y2 - y1]
        else:
            merged.append([x, y, w, h])
    return [tuple(m) for m in merged]  # type: ignore[misc]


#: Column subsampling of the detection masks. Notes are axis-aligned rectangles, so only the
#: vertical resolution matters for timing; every 4th column keeps widths separable (72 -> 18,
#: 48 -> 12 samples) at a quarter of the cost.
COL_STEP = 4


def _strip(frame_bgr: np.ndarray, geom: PlayfieldGeometry) -> np.ndarray:
    """Contiguous copy of the column-subsampled lane strip: ``frame[0:roi, x0:x1:COL_STEP]``.

    ``cv2.inRange`` cannot wrap a column-strided view and would copy it internally once per call
    (PERF finding P1). ``cv2.resize`` with ``INTER_NEAREST`` at an exact integer down-scale picks
    source column ``c * COL_STEP`` for destination column ``c`` (and keeps every row), so the
    result is bit-identical to the strided slice while being about 3x cheaper than a NumPy copy.
    Falls back to ``np.ascontiguousarray`` when the strip width is not a multiple of ``COL_STEP``.
    """
    x_start = geom.lane_x(0)
    roi = frame_bgr[0 : geom.roi_bottom, x_start : x_start + NUM_LANES * geom.lane_width]
    h, w = roi.shape[:2]
    if h == 0 or w == 0 or w % COL_STEP != 0:
        return np.ascontiguousarray(roi[:, ::COL_STEP])
    return cv2.resize(roi, (w // COL_STEP, h), interpolation=cv2.INTER_NEAREST)


def _lane_masks(
    frame_bgr: np.ndarray, geom: PlayfieldGeometry, tol: int
) -> tuple[np.ndarray, np.ndarray]:
    """Head and hold-body masks of the whole lane strip (each lane thresholded with its colour).

    Returns two ``uint8`` masks of shape ``(roi_bottom, NUM_LANES * lane_width // COL_STEP)``;
    mask column ``c`` is frame column ``lane_x(0) + c * COL_STEP``. Lanes sharing a colour are
    thresholded in one call.
    """
    strip = _strip(frame_bgr, geom)
    lw = geom.lane_width // COL_STEP
    head = np.zeros(strip.shape[:2], dtype=np.uint8)
    body = np.zeros(strip.shape[:2], dtype=np.uint8)

    def in_range(color: Sequence[int]) -> np.ndarray:
        c = np.array(color, dtype=np.int16)
        lo = np.clip(c - tol, 0, 255).astype(np.uint8)
        hi = np.clip(c + tol, 0, 255).astype(np.uint8)
        return cv2.inRange(strip, lo, hi)

    groups: dict[tuple[tuple[int, int, int], tuple[int, int, int]], list[int]] = {}
    for lane in range(NUM_LANES):
        groups.setdefault((geom.note_colors[lane], geom.hold_color(lane)), []).append(lane)
    for (note_c, hold_c), lanes in groups.items():
        hm, bm = in_range(note_c), in_range(hold_c)
        for lane in lanes:
            sl = slice(lane * lw, (lane + 1) * lw)
            head[:, sl] = hm[:, sl]
            body[:, sl] = bm[:, sl]
    return head, body


def _boxes_by_lane(
    mask: np.ndarray, geom: PlayfieldGeometry, min_w: int, max_w: int
) -> list[list[tuple[int, int, int, int]]]:
    """Connected components of a strip mask, filtered by width and split per lane.

    Lane separators guarantee components never span two lanes. Boxes are ``(x, y, w, h)`` with
    ``x`` in full-frame coordinates; vertically adjacent fragments (split by the judge line) are
    merged.
    """
    per_lane: list[list[tuple[int, int, int, int]]] = [[] for _ in range(NUM_LANES)]
    if cv2.countNonZero(mask) == 0:
        return per_lane
    x_start = geom.lane_x(0)
    lw = geom.lane_width // COL_STEP
    for x, y, w, h in _components(mask, min_area=max(1, min_w // COL_STEP)):
        w_px = w * COL_STEP  # approximate width in frame pixels
        if not min_w <= w_px <= max_w:
            continue
        lane = min(NUM_LANES - 1, (x + w // 2) // lw)
        per_lane[lane].append((x * COL_STEP + x_start, y, w_px, h))
    gap = geom.judge_thickness + 2
    return [_merge_vertical(b, gap=gap) for b in per_lane]


def detect_frame(
    frame_bgr: np.ndarray, geom: PlayfieldGeometry, tol: int = 28
) -> tuple[list[Detection], list[Detection]]:
    """Detect note heads and hold bodies in all lanes of a frame.

    Heads are blobs about ``note_width`` (72 px) wide in the opaque lane colour; bodies are blobs
    about ``hold_width`` (48 px) wide in the 45 %-alpha colour. A head with a body ending directly
    on its top edge is flagged ``is_hold``. Returns ``(heads, bodies)``.
    """
    head_mask, body_mask = _lane_masks(frame_bgr, geom, tol)
    head_min_w = int(geom.note_width * 0.75)
    body_lo, body_hi = int(geom.hold_width * 0.7), int((geom.hold_width + geom.note_width) / 2)
    head_boxes = _boxes_by_lane(head_mask, geom, head_min_w, geom.lane_width)
    body_boxes = _boxes_by_lane(body_mask, geom, body_lo, body_hi)

    heads: list[Detection] = []
    bodies: list[Detection] = []
    for lane in range(NUM_LANES):
        lane_bodies = [
            Detection(lane, "body", x, y, y + h, w, clipped_top=(y <= 0))
            for x, y, w, h in body_boxes[lane]
        ]
        for x, y, w, h in head_boxes[lane]:
            det = Detection(lane, "head", x, y, y + h, w, clipped_top=(y <= 0))
            det.is_hold = any(abs(b.y_bottom - det.y_top) <= 4 for b in lane_bodies)
            heads.append(det)
        bodies.extend(lane_bodies)
    return heads, bodies


def detect_lane(
    frame_bgr: np.ndarray, lane: int, geom: PlayfieldGeometry, tol: int = 28
) -> tuple[list[Detection], list[Detection]]:
    """Detect note heads and hold bodies in one lane (convenience wrapper of :func:`detect_frame`).

    Returns ``(heads, bodies)`` sorted top-to-bottom.
    """
    heads, bodies = detect_frame(frame_bgr, geom, tol)
    return (
        [d for d in heads if d.lane == lane],
        [d for d in bodies if d.lane == lane],
    )


class VisionAgent:
    """Rhythm-game player that sees only pixels and a timestamp.

    Args:
        latency_ms: input latency to compensate; presses are issued this many ms early.
        tap_ms: how long a tap stays pressed.
        hold_release_lead_ms: release a hold this many ms before the predicted tail time
            (the SPEC tolerates releases up to 110 ms early, so a small lead is safe and frees the
            lane for the next note).
        geometry: playfield layout; defaults to ``spec/rules.json``.
        min_speed_samples: number of tracking samples before the speed estimate replaces the
            default speed.
        max_speed: upper bound (px/ms) on plausible scroll speed, used while bootstrapping the
            speed estimate.
    """

    def __init__(
        self,
        latency_ms: float = 0.0,
        tap_ms: float = 50.0,
        hold_release_lead_ms: float = 20.0,
        geometry: PlayfieldGeometry | None = None,
        min_speed_samples: int = 5,
        max_speed: float = 3.0,
    ) -> None:
        self.latency_ms = float(latency_ms)
        self.tap_ms = float(tap_ms)
        self.hold_release_lead_ms = float(hold_release_lead_ms)
        self.geom = geometry or PlayfieldGeometry.from_rules()
        self.min_speed_samples = int(min_speed_samples)
        self.max_speed = float(max_speed)
        self.reset()

    # ------------------------------------------------------------------ state
    def reset(self) -> None:
        """Forget all tracks and estimates (call between songs)."""
        self.tracks: list[Track] = []
        self._next_id = 0
        self._speed_samples: deque[float] = deque(maxlen=400)
        self._dt_samples: deque[float] = deque(maxlen=120)
        self._last_now: float | None = None
        self._lanes = [_LaneState() for _ in range(NUM_LANES)]
        self.last_heads: list[Detection] = []
        self.last_bodies: list[Detection] = []

    @property
    def speed(self) -> float:
        """Current scroll-speed estimate in px/ms (median of tracking samples)."""
        if len(self._speed_samples) >= self.min_speed_samples:
            return float(statistics.median(self._speed_samples))
        return self.geom.default_speed

    @property
    def speed_estimated(self) -> bool:
        """True once the speed comes from tracking rather than the default."""
        return len(self._speed_samples) >= self.min_speed_samples

    @property
    def frame_dt(self) -> float:
        """Estimated frame interval in ms (median of timestamp deltas; 60 fps default)."""
        if self._dt_samples:
            return float(statistics.median(self._dt_samples))
        return 1000.0 / 60.0

    @property
    def pressed(self) -> list[bool]:
        """Current key-down state per lane."""
        return [ls.down for ls in self._lanes]

    # ------------------------------------------------------------- perception
    def _time_to_judge(self, y_bottom: float) -> float:
        return (self.geom.judge_y - y_bottom) / self.speed

    def _in_judge_occlusion(self, det: Detection) -> bool:
        """Head bottom hidden near/below the judge line -> its y is unreliable."""
        return det.y_bottom >= self.geom.judge_y - 2

    def _update_tracks(self, heads: list[Detection], bodies: list[Detection], now: float) -> None:
        speed = self.speed
        used: set[int] = set()
        for det in sorted(heads, key=lambda d: -d.y_bottom):
            best: Track | None = None
            best_err = 1e9
            for tr in self.tracks:
                if tr.lane != det.lane or tr.track_id in used:
                    continue
                elapsed = max(now - tr.last_seen, 0.0)
                if self.speed_estimated:
                    pred_y = tr.last_y + speed * elapsed
                    err = abs(pred_y - det.y_bottom)
                    tol = 6.0 + 0.5 * speed * elapsed
                else:
                    # Bootstrap (speed unknown): notes only move down and a lane's notes are
                    # further apart than one frame's displacement, so the right track is the
                    # nearest one above the detection.
                    disp = det.y_bottom - tr.last_y
                    err = disp if disp >= -2.0 else 1e9
                    tol = 2.0 + self.max_speed * elapsed
                if err < best_err and err <= tol:
                    best, best_err = tr, err
            occluded = self._in_judge_occlusion(det)
            if best is None:
                if occluded:
                    continue  # never start a track from an unreliable position
                tr = Track(
                    track_id=self._next_id,
                    lane=det.lane,
                    hit_time=now + self._time_to_judge(det.y_bottom),
                    last_y=float(det.y_bottom),
                    last_seen=now,
                    is_hold=det.is_hold,
                    first_y=float(det.y_bottom),
                    first_seen=now,
                )
                self._next_id += 1
                self.tracks.append(tr)
                used.add(tr.track_id)
                continue
            used.add(best.track_id)
            best.is_hold = best.is_hold or det.is_hold
            if occluded:
                continue  # keep the prediction made from clean observations
            # Speed sample over the longest clean baseline of this track: pixel rounding
            # (+-0.5 px) then contributes only ~1/baseline relative error.
            if best.first_y is not None and now - best.first_seen > 0:
                sample = (det.y_bottom - best.first_y) / (now - best.first_seen)
                if sample > 0:
                    self._speed_samples.append(sample)
            best.last_y = float(det.y_bottom)
            best.last_seen = now
            best.hits += 1
            best.hit_time = now + self._time_to_judge(det.y_bottom)

        # Hold tails: the body whose bottom rests on a hold head (or on the judge line while held).
        for tr in self.tracks:
            if not tr.is_hold:
                continue
            body = self._body_for_track(tr, bodies, now)
            if body is not None and not body.clipped_top:
                tr.tail_time = now + self._time_to_judge(body.y_top)

        # Drop stale tracks.
        horizon = 250.0
        self.tracks = [
            t
            for t in self.tracks
            if now - max(t.hit_time, t.tail_time or t.hit_time) < horizon
            or (self._lanes[t.lane].holding_track is t)
        ]

    def _body_for_track(self, tr: Track, bodies: list[Detection], now: float) -> Detection | None:
        """Find the hold body belonging to ``tr`` (directly above its head's current position)."""
        head_y = tr.last_y + self.speed * (now - tr.last_seen)
        head_top = min(head_y, self.geom.judge_y + 2) - self.geom.note_height
        cands = [
            b
            for b in bodies
            if b.lane == tr.lane and b.y_bottom >= head_top - 8 and b.y_top < self.geom.judge_y
        ]
        if not cands:
            return None
        return max(cands, key=lambda b: b.y_bottom)

    # ----------------------------------------------------------------- action
    def act(self, frame_bgr: np.ndarray, now_ms: float) -> list[bool]:
        """Observe a frame at song time ``now_ms`` and return the key-down state per lane."""
        now = float(now_ms)
        if self._last_now is not None and now > self._last_now:
            self._dt_samples.append(now - self._last_now)
        self._last_now = now
        dt = self.frame_dt

        heads, bodies = detect_frame(frame_bgr, self.geom)
        self.last_heads, self.last_bodies = heads, bodies
        self._update_tracks(heads, bodies, now)

        for lane, ls in enumerate(self._lanes):
            pending = sorted(
                (t for t in self.tracks if t.lane == lane and not t.fired),
                key=lambda t: t.hit_time,
            )
            # Notes we can no longer hit (more than the GOOD window late) are abandoned.
            for t in pending:
                if now - (t.hit_time - self.latency_ms) > 100.0:
                    t.fired = True
            pending = [t for t in pending if not t.fired]
            nxt = pending[0] if pending else None
            target = (nxt.hit_time - self.latency_ms) if nxt is not None else None

            # --- releases
            if ls.down:
                held = ls.holding_track
                if held is not None:
                    tail = held.tail_time
                    if tail is not None and now >= tail - self.hold_release_lead_ms - dt / 2:
                        self._release(ls)
                    elif tail is None and now - held.hit_time > 10_000:
                        self._release(ls)  # safety net: never hold forever
                elif now - ls.press_time >= self.tap_ms - dt / 2:
                    self._release(ls)
                # A press is due next frame but we are still down: release now to make an edge.
                if ls.down and target is not None and target - (now + dt) < dt / 2:
                    if held is None or (held.tail_time is not None and now >= held.tail_time - 110):
                        self._release(ls)

            # --- presses (on the frame closest to the target time)
            if not ls.down and nxt is not None and target is not None and target - now < dt / 2:
                ls.down = True
                ls.press_time = now
                nxt.fired = True
                ls.holding_track = nxt if nxt.is_hold else None

        return self.pressed

    @staticmethod
    def _release(ls: _LaneState) -> None:
        ls.down = False
        ls.holding_track = None


# ---------------------------------------------------------------------- debug overlay
def draw_overlay(
    frame_bgr: np.ndarray, agent: VisionAgent, now_ms: float | None = None
) -> np.ndarray:
    """Return a copy of ``frame_bgr`` with the agent's detections and predictions drawn on it.

    Heads are outlined green (taps) or orange (holds), hold bodies yellow, the predicted
    time-to-hit of each track is printed next to it, and pressed lanes are marked at the judge line.
    """
    img = frame_bgr.copy()
    g = agent.geom
    for d in agent.last_bodies:
        cv2.rectangle(img, (d.x - 1, d.y_top), (d.x + d.width, d.y_bottom - 1), (0, 230, 255), 1)
    for d in agent.last_heads:
        color = (0, 140, 255) if d.is_hold else (0, 255, 0)
        cv2.rectangle(img, (d.x - 2, d.y_top - 2), (d.x + d.width + 1, d.y_bottom + 1), color, 2)
    if now_ms is not None:
        for t in agent.tracks:
            if t.fired:
                continue
            dt = t.hit_time - now_ms
            y = int(g.judge_y - dt * agent.speed)
            label_y = y - g.note_height - 3
            if 10 < label_y and y < g.judge_y:
                cv2.putText(
                    img,
                    f"{dt:.0f}ms",
                    (g.lane_x(t.lane) + 6, label_y),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.35,
                    (255, 255, 255),
                    1,
                    cv2.LINE_AA,
                )
    for lane, down in enumerate(agent.pressed):
        if down:
            x = g.lane_x(lane)
            cv2.rectangle(
                img, (x + 2, g.judge_y - 3), (x + g.lane_width - 3, g.judge_y + 3), (0, 0, 255), -1
            )
    est = "est" if agent.speed_estimated else "default"
    cv2.putText(
        img,
        f"speed {agent.speed:.3f}px/ms ({est})",
        (4, 16),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.4,
        (200, 200, 200),
        1,
        cv2.LINE_AA,
    )
    return img


# ---------------------------------------------------------------------------- runner
def _sim_score(sim: Any) -> Any:
    """Best-effort access to the simulator's ScoreState."""
    for name in ("score", "judge", "engine", "judge_engine"):
        obj = getattr(sim, name, None)
        if obj is None:
            continue
        if hasattr(obj, "accuracy"):
            return obj
        sc = getattr(obj, "score", None)
        if sc is not None and hasattr(sc, "accuracy"):
            return sc
    raise AttributeError("Simulator exposes no score state")


def run_episode(
    chart: Any,
    fps: int = 60,
    speed: float = 0.6,
    latency_ms: float = 0.0,
    gif_path: str | Path | None = None,
    gif_max_frames: int = 600,
    gif_stride: int = 2,
    agent: VisionAgent | None = None,
    sim_latency_ms: float = 0.0,
) -> Any:
    """Play ``chart`` in the Simulator with a VisionAgent and return the final ScoreState.

    The agent receives only rendered frames and timestamps. If ``gif_path`` is given, a
    debug-overlay GIF of (at most ``gif_max_frames``) frames is written. ``sim_latency_ms``
    delays every input in the simulator (models hardware latency); set the agent's
    ``latency_ms`` to compensate it.
    """
    from beatpilot.render import render_frame
    from beatpilot.sim import Simulator

    sim = Simulator(chart, speed=speed, fps=fps, input_latency_ms=sim_latency_ms)
    sim.reset()
    agent = agent or VisionAgent(latency_ms=latency_ms)
    agent.reset()
    frame_ms = 1000.0 / float(fps)
    pressed = [False] * NUM_LANES
    gif_frames: list[np.ndarray] = []
    i = 0
    while True:
        # The next step() happens at frame_index * frame_ms and applies our edges at that time,
        # so the agent observes the playfield at exactly that time (like a real render loop).
        now = getattr(sim, "frame", i) * frame_ms
        frame = render_frame(sim.visible_notes(), now, speed=speed, pressed=pressed)
        pressed = agent.act(frame, now)
        if gif_path is not None and i % gif_stride == 0 and len(gif_frames) < gif_max_frames:
            if any(agent.last_heads) or len(gif_frames) > 0:
                gif_frames.append(draw_overlay(frame, agent, now))
        res = sim.step(list(pressed))
        i += 1
        if res.done:
            break
    if gif_path is not None and gif_frames:
        _write_gif(gif_frames, Path(gif_path), fps=max(1, fps // gif_stride))
    return _sim_score(sim)


def _write_gif(frames: list[np.ndarray], path: Path, fps: int) -> None:
    """Write BGR frames as an animated GIF (Pillow if available, else imageio)."""
    rgb = [
        cv2.cvtColor(
            cv2.resize(f, (f.shape[1] // 2, f.shape[0] // 2), interpolation=cv2.INTER_AREA),
            cv2.COLOR_BGR2RGB,
        )
        for f in frames
    ]
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        from PIL import Image

        imgs = [Image.fromarray(f) for f in rgb]
        imgs[0].save(path, save_all=True, append_images=imgs[1:], duration=int(1000 / fps), loop=0)
    except ImportError:  # pragma: no cover - depends on environment
        import imageio.v2 as imageio

        imageio.mimsave(path, rgb, duration=1.0 / fps)  # type: ignore[arg-type]


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entry point: play a chart with the vision agent and print the result."""
    ap = argparse.ArgumentParser(
        prog="python -m beatpilot.agents.vision", description=__doc__.splitlines()[0]
    )
    ap.add_argument("--chart", required=True, help="path to a chart JSON file")
    ap.add_argument("--fps", type=int, default=60)
    ap.add_argument(
        "--speed", type=float, default=0.6, help="scroll speed px/ms (unknown to the agent)"
    )
    ap.add_argument("--latency", type=float, default=0.0, help="latency compensation in ms")
    ap.add_argument("--sim-latency", type=float, default=0.0, help="input latency simulated (ms)")
    ap.add_argument("--gif", default=None, help="write a debug-overlay GIF here")
    args = ap.parse_args(argv)

    from beatpilot.chart import load_chart

    chart = load_chart(args.chart)
    sc = run_episode(
        chart,
        fps=args.fps,
        speed=args.speed,
        latency_ms=args.latency,
        gif_path=args.gif,
        sim_latency_ms=args.sim_latency,
    )
    counts = getattr(sc, "counts", {})
    print(f"chart     : {args.chart}")
    print(f"fps       : {args.fps}")
    print(f"accuracy  : {sc.accuracy:.2f}%")
    print(f"score     : {sc.score}")
    print(f"max combo : {getattr(sc, 'max_combo', '?')}")
    print(f"counts    : {dict(counts) if counts else counts}")
    if args.gif:
        print(f"gif       : {args.gif}")
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
