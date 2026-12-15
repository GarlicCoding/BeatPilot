"""Pixel-exact Python renderer of the BeatPilot playfield (SPEC §5).

This module defines the *world* the vision agent sees, and mirrors the web canvas renderer
(``game/src/render``). Every pixel decision is deterministic and documented here so the two
implementations can be compared bit-for-bit.

Geometry and rounding conventions
---------------------------------
* Canvas: 480×720, ``uint8`` BGR (OpenCV order), background ``#0b0f1a``.
* Lane ``i`` spans ``x ∈ [80 + 80*i, 160 + 80*i)``.
* Lane separators (``#1f2a44``, 2 px, full height) sit at each lane boundary
  ``b ∈ {80, 160, 240, 320, 400}`` and cover the columns ``[b-1, b+1)`` (i.e. ``b-1`` and ``b``).
* Judge line (``#ff4d6d``) covers rows ``610..613`` (``[610, 614)``) across the lanes
  ``x ∈ [80, 400)``. It is drawn **last**, on top of notes, so it is always visible.
* Note bottom edge: ``y_bottom = 612 - (t - now) * speed`` (float), rounded with
  **round-half-up**: ``yb = floor(y_bottom + 0.5)``. A note head is the rectangle with rows
  ``[yb - 18, yb)`` and columns ``[x0 + 4, x0 + 76)``.
* Hold body: columns ``[x0 + 16, x0 + 64)`` (48 px, centred), rows ``[yb_tail, yb_head)`` where
  ``yb_tail`` is the rounded ``y_bottom`` of time ``t + dur``. The head rectangle is drawn on top.
  While the hold is being held (head judged, ``holding`` true) the head is not drawn and the body
  spans rows ``[yb_tail, 612)`` (from the judge line up). The body colour is the lane colour at
  45 % alpha pre-blended over the background: ``c = round(0.45*fg + 0.55*bg)`` per channel, drawn
  opaque.
* Pressed-lane highlight: lane colour at 25 % alpha pre-blended over the background, columns
  ``[x0 + 1, x0 + 79)`` (between separators), rows ``[640, 720)`` only (SPEC effects area).
* All rectangles are clipped to the canvas; fully off-screen notes are skipped.

Draw order: cached static layer (background + separators) → pressed highlights → hold bodies →
note heads → judge line.

Which notes are drawn
---------------------
``render_frame`` duck-types ``NoteState``-like objects from :mod:`beatpilot.judge`: attributes
``.note`` (with ``.t``, ``.lane``, ``.type``, ``.dur``), ``.head``, ``.tail`` (``None`` while
unjudged) and ``.holding``. Plain note objects (having ``.t``/``.lane`` directly) are treated as
unjudged. Rules:

* tap: drawn only while its head is unjudged;
* hold, head unjudged: body + head;
* hold, head judged (not ``"MISS"``) and ``holding`` and tail unjudged: body from the judge line
  up;
* anything else (judged tap, missed/finished hold): not drawn. A hold whose head is ``"MISS"`` is
  never drawn, even if ``holding`` is (inconsistently) true, matching the web renderer.
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Sequence
from pathlib import Path
from typing import Any

import cv2
import numpy as np

__all__ = [
    "WIDTH",
    "HEIGHT",
    "LANES",
    "LANE_X0",
    "LANE_WIDTH",
    "JUDGE_Y",
    "JUDGE_ROWS",
    "NOTE_WIDTH",
    "NOTE_HEIGHT",
    "HOLD_WIDTH",
    "HOLD_ALPHA",
    "HIGHLIGHT_ALPHA",
    "EFFECTS_MIN_Y",
    "DEFAULT_SPEED",
    "BG_BGR",
    "SEPARATOR_BGR",
    "JUDGE_BGR",
    "NOTE_BGR",
    "HOLD_BGR",
    "HIGHLIGHT_BGR",
    "hex_to_bgr",
    "blend",
    "lane_x0",
    "note_y_bottom",
    "round_half_up",
    "background",
    "render_frame",
    "save_gif",
]

# --------------------------------------------------------------------------------------------
# Constants (mirror spec/rules.json "playfield"; tests assert they stay in sync)
# --------------------------------------------------------------------------------------------
WIDTH = 480
HEIGHT = 720
LANES = 4
LANE_X0 = 80
LANE_WIDTH = 80
JUDGE_Y = 612
JUDGE_THICKNESS = 4
JUDGE_ROWS = (JUDGE_Y - 2, JUDGE_Y + 2)  # half-open [610, 614)
NOTE_WIDTH = 72
NOTE_HEIGHT = 18
HOLD_WIDTH = 48
HOLD_ALPHA = 0.45
HIGHLIGHT_ALPHA = 0.25
EFFECTS_MIN_Y = 640
DEFAULT_SPEED = 0.6
SEPARATOR_WIDTH = 2


def hex_to_bgr(color: str) -> tuple[int, int, int]:
    """Convert ``"#rrggbb"`` to an OpenCV ``(b, g, r)`` tuple."""
    s = color.lstrip("#")
    if len(s) != 6:
        raise ValueError(f"expected #rrggbb, got {color!r}")
    r, g, b = int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)
    return (b, g, r)


def round_half_up(x: float) -> int:
    """Round to the nearest integer, ties toward +inf (``floor(x + 0.5)``)."""
    return int(math.floor(x + 0.5))


def blend(fg: tuple[int, int, int], bg: tuple[int, int, int], alpha: float) -> tuple[int, int, int]:
    """Pre-blend ``fg`` at ``alpha`` over opaque ``bg``; each channel rounded half-up."""
    return tuple(  # type: ignore[return-value]
        round_half_up(alpha * f + (1.0 - alpha) * b) for f, b in zip(fg, bg, strict=False)
    )


BG_BGR = hex_to_bgr("#0b0f1a")
SEPARATOR_BGR = hex_to_bgr("#1f2a44")
JUDGE_BGR = hex_to_bgr("#ff4d6d")
NOTE_BGR: tuple[tuple[int, int, int], ...] = tuple(
    hex_to_bgr(c) for c in ("#4cc9f0", "#f1faee", "#f1faee", "#4cc9f0")
)
HOLD_BGR: tuple[tuple[int, int, int], ...] = tuple(blend(c, BG_BGR, HOLD_ALPHA) for c in NOTE_BGR)
HIGHLIGHT_BGR: tuple[tuple[int, int, int], ...] = tuple(
    blend(c, BG_BGR, HIGHLIGHT_ALPHA) for c in NOTE_BGR
)


def lane_x0(lane: int) -> int:
    """Left x of lane ``lane`` (inclusive)."""
    return LANE_X0 + LANE_WIDTH * lane


def note_y_bottom(t: float, now: float, speed: float = DEFAULT_SPEED) -> float:
    """Unrounded y of a note's bottom edge (SPEC §5): ``612 - (t - now) * speed``."""
    return JUDGE_Y - (t - now) * speed


# --------------------------------------------------------------------------------------------
# Static layer
# --------------------------------------------------------------------------------------------
_BACKGROUND: np.ndarray | None = None


def background() -> np.ndarray:
    """Return the cached static layer (background + lane separators). Do not mutate it."""
    global _BACKGROUND
    if _BACKGROUND is None:
        img = np.empty((HEIGHT, WIDTH, 3), dtype=np.uint8)
        img[:, :] = BG_BGR
        for i in range(LANES + 1):
            b = LANE_X0 + LANE_WIDTH * i
            img[:, b - SEPARATOR_WIDTH // 2 : b + SEPARATOR_WIDTH // 2] = SEPARATOR_BGR
        img.setflags(write=False)
        _BACKGROUND = img
    return _BACKGROUND


# --------------------------------------------------------------------------------------------
# Drawing helpers
# --------------------------------------------------------------------------------------------
def _fill(img: np.ndarray, x0: int, y0: int, x1: int, y1: int, color: tuple[int, int, int]) -> None:
    """Fill the half-open rect, clipped to the canvas (no-op when empty after clipping)."""
    x0c, x1c = max(0, x0), min(WIDTH, x1)
    y0c, y1c = max(0, y0), min(HEIGHT, y1)
    if x0c < x1c and y0c < y1c:
        img[y0c:y1c, x0c:x1c] = color


def _note_fields(obj: Any) -> tuple[Any, Any, Any, bool]:
    """Return ``(note, head, tail, holding)`` from a NoteState-like or plain note object."""
    note = getattr(obj, "note", None)
    if note is None:
        return obj, None, None, False
    return (
        note,
        getattr(obj, "head", None),
        getattr(obj, "tail", None),
        bool(getattr(obj, "holding", False)),
    )


def render_frame(
    notes_states: Iterable[Any],
    now: float,
    speed: float = DEFAULT_SPEED,
    pressed: Sequence[bool] | None = None,
) -> np.ndarray:
    """Render one playfield frame.

    Args:
        notes_states: NoteState-like objects (see module docstring) or plain notes. Order does
            not matter; all hold bodies are drawn before all heads.
        now: song time in ms.
        speed: scroll speed in px/ms.
        pressed: optional per-lane key-down flags; pressed lanes get a highlight at y ∈ [640,720).

    Returns:
        A new ``(720, 480, 3)`` ``uint8`` BGR image.
    """
    img = background().copy()

    if pressed is not None:
        for lane, down in enumerate(pressed[:LANES]):
            if down:
                x0 = lane_x0(lane)
                _fill(img, x0 + 1, EFFECTS_MIN_Y, x0 + LANE_WIDTH - 1, HEIGHT, HIGHLIGHT_BGR[lane])

    heads: list[tuple[int, int]] = []  # (lane, yb)
    for obj in notes_states:
        note, head, tail, holding = _note_fields(obj)
        lane = int(note.lane)
        if not 0 <= lane < LANES:
            continue
        t = float(note.t)
        is_hold = getattr(note, "type", "tap") == "hold"
        yb_head = round_half_up(note_y_bottom(t, now, speed))
        x0 = lane_x0(lane)

        if head is None:
            if is_hold:
                dur = float(getattr(note, "dur", 0) or 0)
                yb_tail = round_half_up(note_y_bottom(t + dur, now, speed))
                bx = x0 + (LANE_WIDTH - HOLD_WIDTH) // 2
                _fill(img, bx, yb_tail, bx + HOLD_WIDTH, yb_head, HOLD_BGR[lane])
            heads.append((lane, yb_head))
        elif is_hold and holding and tail is None and head != "MISS":
            # A MISSed head is never drawn, even with ``holding`` set (an engine state the judges
            # cannot produce): matches ``buildNoteDrawList`` in game/src/render (PARITY finding 1).
            dur = float(getattr(note, "dur", 0) or 0)
            yb_tail = round_half_up(note_y_bottom(t + dur, now, speed))
            bx = x0 + (LANE_WIDTH - HOLD_WIDTH) // 2
            _fill(img, bx, yb_tail, bx + HOLD_WIDTH, JUDGE_Y, HOLD_BGR[lane])

    nx = (LANE_WIDTH - NOTE_WIDTH) // 2
    for lane, yb in heads:
        x0 = lane_x0(lane) + nx
        _fill(img, x0, yb - NOTE_HEIGHT, x0 + NOTE_WIDTH, yb, NOTE_BGR[lane])

    img[JUDGE_ROWS[0] : JUDGE_ROWS[1], LANE_X0 : LANE_X0 + LANES * LANE_WIDTH] = JUDGE_BGR
    return img


# --------------------------------------------------------------------------------------------
# Animation export
# --------------------------------------------------------------------------------------------
def save_gif(frames: Sequence[np.ndarray], path: str | Path, fps: int = 30) -> Path:
    """Save BGR frames as an animated GIF (via imageio) or, if unavailable, an MP4 (OpenCV).

    Args:
        frames: sequence of ``(H, W, 3)`` uint8 BGR frames, all the same size.
        path: target path (``.gif`` recommended).
        fps: playback rate.

    Returns:
        The path actually written (suffix becomes ``.mp4`` when the OpenCV fallback is used).
    """
    if len(frames) == 0:
        raise ValueError("no frames to save")
    if fps <= 0:
        raise ValueError("fps must be positive")
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    try:
        import imageio.v3 as iio  # type: ignore[import-not-found]

        rgb = np.stack([cv2.cvtColor(f, cv2.COLOR_BGR2RGB) for f in frames])
        iio.imwrite(out, rgb, extension=".gif", duration=round(1000 / fps), loop=0)
        return out
    except Exception:  # imageio missing or no GIF plugin → MP4 fallback
        pass
    mp4 = out.with_suffix(".mp4")
    h, w = frames[0].shape[:2]
    fourcc = cv2.VideoWriter_fourcc(*"mp4v")  # type: ignore[attr-defined]
    writer = cv2.VideoWriter(str(mp4), fourcc, float(fps), (w, h))
    if not writer.isOpened():
        raise RuntimeError(f"could not open video writer for {mp4}")
    try:
        for f in frames:
            writer.write(np.ascontiguousarray(f, dtype=np.uint8))
    finally:
        writer.release()
    return mp4
