#!/usr/bin/env python3
"""Render the README demo GIF: the vision agent playing with its debug overlay.

The agent plays a chart in the deterministic simulator at 60 fps, seeing only rendered frames.
Every second frame inside the recording window is captured (-> 30 fps GIF) with the agent's
detections drawn on top (green = tap heads, orange = hold heads, yellow = hold bodies, numbers =
predicted ms until hit, red bar = key down) plus a stats strip at the bottom.

Usage::

    python scripts/make_media.py                                  # docs/media/vision_demo.gif
    python scripts/make_media.py --chart prism-runner --start 20000 --seconds 8

It also copies ``ai/results/rl_learning_curve.png`` into ``docs/media/`` for the README.
"""

from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path
from typing import Any

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ai"))

from beatpilot.agents.vision import VisionAgent, draw_overlay  # noqa: E402
from beatpilot.chart import load_chart  # noqa: E402
from beatpilot.render import render_frame  # noqa: E402
from beatpilot.sim import Simulator  # noqa: E402

LANES = 4
STRIP_H = 56
WEIGHTS = {"PERFECT": 1.0, "GREAT": 0.7, "GOOD": 0.3, "MISS": 0.0}  # SPEC section 3
JUDGE_COLORS = {
    "PERFECT": (240, 201, 76),
    "GREAT": (110, 220, 120),
    "GOOD": (80, 200, 255),
    "MISS": (109, 77, 255),
}


def stats_strip(width: int, sc: Any, last_judgment: str | None, title: str) -> np.ndarray:
    """Dark strip with the title, accuracy, combo and the latest judgment (uint8 BGR)."""
    strip = np.full((STRIP_H, width, 3), (26, 15, 11), dtype=np.uint8)
    font = cv2.FONT_HERSHEY_SIMPLEX
    cv2.putText(
        strip, f"VISION AGENT  |  {title}", (10, 20), font, 0.5, (238, 250, 241), 1, cv2.LINE_AA
    )
    counts = dict(sc.counts)
    judged = sum(counts.values())
    weighted = sum(WEIGHTS.get(k, 0.0) * v for k, v in counts.items())
    acc = f"{100.0 * weighted / judged:.2f}%" if judged else "--"  # running accuracy so far
    cv2.putText(
        strip,
        f"acc {acc}   combo {sc.combo}   miss {dict(sc.counts).get('MISS', 0)}",
        (10, 44),
        font,
        0.5,
        (200, 200, 200),
        1,
        cv2.LINE_AA,
    )
    if last_judgment:
        color = JUDGE_COLORS.get(last_judgment, (255, 255, 255))
        (tw, _), _ = cv2.getTextSize(last_judgment, font, 0.6, 2)
        cv2.putText(strip, last_judgment, (width - tw - 10, 44), font, 0.6, color, 2, cv2.LINE_AA)
    return strip


def record(
    chart_id: str, start_ms: float, seconds: float, fps: int = 60, gif_fps: int = 30
) -> list[np.ndarray]:
    chart = load_chart(ROOT / "charts" / f"{chart_id}.json")
    title = str(chart.meta.get("title", chart_id))
    speed = 0.6
    sim = Simulator(chart, speed=speed, fps=fps)
    sim.reset()
    agent = VisionAgent()
    agent.reset()
    frame_ms = 1000.0 / fps
    stride = max(1, round(fps / gif_fps))
    end_ms = start_ms + seconds * 1000.0
    pressed = [False] * LANES
    frames: list[np.ndarray] = []
    last_j: str | None = None
    while True:
        now = sim.frame * frame_ms
        frame = render_frame(sim.visible_notes(), now, speed=speed, pressed=pressed)
        pressed = list(agent.act(frame, now))
        res = sim.step(pressed)
        for ev in res.events:
            j = getattr(ev, "judgment", None)
            if j is not None:
                last_j = str(getattr(j, "value", j))
        if start_ms <= now < end_ms and sim.frame % stride == 0:
            over = draw_overlay(frame, agent, now)
            img = np.vstack([over, stats_strip(over.shape[1], sim.score, last_j, title)])
            frames.append(np.ascontiguousarray(img, dtype=np.uint8))
        if now >= end_ms or res.done:
            break
    return frames


def save_gif(frames: list[np.ndarray], path: Path, fps: int, scale: float) -> int:
    from PIL import Image

    imgs = []
    for f in frames:
        if scale != 1.0:
            f = cv2.resize(
                f,
                (round(f.shape[1] * scale), round(f.shape[0] * scale)),
                interpolation=cv2.INTER_AREA,
            )
        imgs.append(
            Image.fromarray(cv2.cvtColor(f, cv2.COLOR_BGR2RGB)).quantize(
                colors=64, method=Image.Quantize.MEDIANCUT
            )
        )
    path.parent.mkdir(parents=True, exist_ok=True)
    imgs[0].save(
        path,
        save_all=True,
        append_images=imgs[1:],
        duration=round(1000 / fps),
        loop=0,
        optimize=True,
    )
    return path.stat().st_size


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--chart", default="prism-runner")
    ap.add_argument("--start", type=float, default=20000.0, help="recording start (song ms)")
    ap.add_argument("--seconds", type=float, default=8.0)
    ap.add_argument("--scale", type=float, default=0.75)
    ap.add_argument("--max-mb", type=float, default=4.0)
    ap.add_argument("--out", type=Path, default=ROOT / "docs" / "media" / "vision_demo.gif")
    ap.add_argument(
        "--no-copy", action="store_true", help="do not copy result PNGs into docs/media"
    )
    args = ap.parse_args(argv)

    frames = record(args.chart, args.start, args.seconds)
    scale = args.scale
    while True:
        size = save_gif(frames, args.out, 30, scale)
        if size <= args.max_mb * 1024 * 1024 or scale < 0.35:
            break
        scale *= 0.85
    h, w = frames[0].shape[:2]
    print(
        f"wrote {args.out}: {len(frames)} frames, {w}x{h} * {scale:.2f}, "
        f"{size / 1024 / 1024:.2f} MB"
    )
    if not args.no_copy:
        copy_results(args.out.parent)
    return 0


#: Result images produced by other tools that the README embeds from ``docs/media``.
RESULT_IMAGES = (ROOT / "ai" / "results" / "rl_learning_curve.png",)


def copy_results(media_dir: Path) -> list[Path]:
    """Copy result PNGs (e.g. the RL learning curve) next to the GIF so docs can embed them."""
    copied = []
    for src in RESULT_IMAGES:
        if src.exists():
            dst = media_dir / src.name
            shutil.copyfile(src, dst)
            copied.append(dst)
            print(f"copied {src.relative_to(ROOT)} -> {dst.relative_to(ROOT)}")
        else:
            print(f"skipped {src.relative_to(ROOT)} (not found)")
    return copied


if __name__ == "__main__":
    sys.exit(main())
