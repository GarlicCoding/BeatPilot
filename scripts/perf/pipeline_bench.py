#!/usr/bin/env python3
"""Python pipeline benchmark: simulator + renderer FPS and vision-agent FPS.

Runs the same loop as ``beatpilot.agents.vision.run_episode`` (observe → act → step), but times each
stage separately with ``perf_counter_ns``:

  * ``visible``  – ``Simulator.visible_notes()`` (which notes the renderer gets),
  * ``render``   – ``render.render_frame()`` (480×720 BGR frame),
  * ``act``      – ``VisionAgent.act()`` (colour masks, blobs, tracking, press decisions),
  * ``step``     – ``Simulator.step()`` (input scheduling + JudgeEngine).

Workloads (60 fps, speed 0.6, no latency):
  * built-in charts from ``charts/index.json`` (default: levels 2 / 6 / 10, ``--all``: all five),
    played to the end by the vision agent;
  * synthetic 1k / 10k / 100k-note charts (``workload.py``), first 1000 frames only, to show how
    per-frame cost scales with chart length.

Also reports ``sim+render`` FPS with an oracle policy (no agent; perfect presses from the chart).

Usage: ``python3 scripts/perf/pipeline_bench.py [--quick | --all]``
(default ~70 s; --all ~90 s; --quick: 2 charts, no 100k)
Writes ``scripts/perf/results/pipeline.json`` and prints markdown tables.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import sys
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import cv2  # noqa: E402
import numpy as np  # noqa: E402
from workload import ROOT, make_chart  # noqa: E402

from beatpilot.agents.vision import VisionAgent  # noqa: E402
from beatpilot.chart import Chart, load_chart  # noqa: E402
from beatpilot.render import render_frame  # noqa: E402
from beatpilot.sim import Simulator  # noqa: E402

clock = time.perf_counter_ns
STAGES = ("visible", "render", "act", "step")
SCALING_FRAMES = 1000


def run(
    chart: Chart, *, agent: bool, fps: int = 60, speed: float = 0.6, max_frames: int | None = None
) -> dict[str, Any]:
    sim = Simulator(chart, speed=speed, fps=fps)
    va = VisionAgent() if agent else None
    frame_ms = 1000.0 / fps
    pressed = [False] * 4
    acc = dict.fromkeys(STAGES, 0)
    worst = 0
    frames = 0
    # Oracle needs a moving start pointer to stay O(1) per frame.
    notes = chart.notes
    lo = 0
    t_start = clock()
    while True:
        now = sim.frame * frame_ms
        f0 = clock()
        vis = sim.visible_notes()
        f1 = clock()
        img = render_frame(vis, now, speed=speed, pressed=pressed)
        f2 = clock()
        if va is not None:
            pressed = va.act(img, now)
        else:
            while lo < len(notes) and notes[lo].t + 2000 < now:
                lo += 1
            pressed = [False] * 4
            j = lo
            while j < len(notes) and notes[j].t - frame_ms / 2 <= now:
                n = notes[j]
                if now < n.t + (n.dur if n.is_hold else 40):
                    pressed[n.lane] = True
                j += 1
        f3 = clock()
        res = sim.step(list(pressed))
        f4 = clock()
        acc["visible"] += f1 - f0
        acc["render"] += f2 - f1
        acc["act"] += f3 - f2
        acc["step"] += f4 - f3
        worst = max(worst, f4 - f0)
        frames += 1
        if res.done or (max_frames is not None and frames >= max_frames):
            break
    wall = clock() - t_start
    sc = sim.score
    per = {k: v / frames / 1e3 for k, v in acc.items()}  # µs per frame
    return {
        "chart": chart.id,
        "notes": len(chart.notes),
        "agent": "vision" if agent else "oracle",
        "frames": frames,
        "complete": bool(res.done),
        "wallS": wall / 1e9,
        "fps": frames / (wall / 1e9),
        "usPerFrame": per,
        "worstFrameUs": worst / 1e3,
        "simRenderFps": 1e6 / (per["visible"] + per["render"] + per["step"]),
        "actFps": 1e6 / per["act"] if agent else None,
        "accuracy": sc.accuracy,
        "maxCombo": sc.max_combo,
        "counts": dict(sc.counts),
    }


def micro_render() -> dict[str, float]:
    """render_frame() alone on a fixed busy scene, and the cost of its fixed parts."""
    chart = make_chart(400, seed=5)
    sim = Simulator(chart, speed=0.6, fps=60)
    for _ in range(200):  # advance into the song so the scene is busy
        sim.step([False] * 4)
    vis = sim.visible_notes()
    now = sim.now
    reps = 400
    t0 = clock()
    for _ in range(reps):
        img = render_frame(vis, now, 0.6, [True, False, True, False])
    per = (clock() - t0) / reps / 1e3
    t0 = clock()
    for _ in range(reps):
        render_frame([], now, 0.6, None)
    empty = (clock() - t0) / reps / 1e3
    va = VisionAgent()
    t0 = clock()
    for i in range(reps):
        va.act(img, now + i * 16.67)
    act = (clock() - t0) / reps / 1e3
    t0 = clock()
    for _ in range(reps):
        cv2.inRange(img, np.array([0, 0, 0], np.uint8), np.array([255, 255, 255], np.uint8))
    inrange = (clock() - t0) / reps / 1e3
    return {
        "visibleNotes": len(vis),
        "renderUs": per,
        "renderEmptyUs": empty,
        "actStaticSceneUs": act,
        "cvInRangeFullFrameUs": inrange,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--quick", action="store_true")
    ap.add_argument("--all", action="store_true", help="all 5 built-in charts")
    a = ap.parse_args()
    started = time.time()
    cv2.setNumThreads(1)  # 2 shared cores: keep OpenCV from oversubscribing

    index = json.loads((ROOT / "charts" / "index.json").read_text(encoding="utf-8"))
    if a.quick:
        index = index[:2]
    elif not a.all:
        index = index[::2]  # easiest, middle and hardest chart keeps the default run under ~70 s
    rows: list[dict[str, Any]] = []
    for entry in index:
        chart = load_chart(ROOT / entry["url"])
        r = run(chart, agent=True)
        r["level"] = entry.get("level")
        rows.append(r)
        print(f"vision {r['chart']}: {r['fps']:.0f} fps, acc {r['accuracy']:.2f}%", file=sys.stderr)
    oracle = []
    for entry in index[:2]:
        chart = load_chart(ROOT / entry["url"])
        oracle.append(run(chart, agent=False))
    scaling = []
    for n in (1_000, 10_000) if a.quick else (1_000, 10_000, 100_000):
        chart = make_chart(n)
        for agent in (False, True):
            scaling.append(run(chart, agent=agent, max_frames=SCALING_FRAMES))
        print(f"scaling n={n} done", file=sys.stderr)
    micro = micro_render()

    meta: dict[str, Any] = {
        "python": platform.python_version(),
        "numpy": np.__version__,
        "opencv": cv2.__version__,
        "cpus": os.cpu_count(),
        "loadavg": os.getloadavg(),
        "seconds": time.time() - started,
        "date": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    }
    (HERE / "results").mkdir(exist_ok=True)
    (HERE / "results" / "pipeline.json").write_text(
        json.dumps(
            {"meta": meta, "vision": rows, "oracle": oracle, "scaling": scaling, "micro": micro},
            indent=1,
        )
    )

    def stage_cells(r: dict[str, Any]) -> str:
        u = r["usPerFrame"]
        return " | ".join(f"{u[k]:.0f}" for k in STAGES)

    la = " ".join(f"{x:.1f}" for x in os.getloadavg())
    print(
        f"\nPipeline bench — Python {meta['python']}, numpy {meta['numpy']}, "
        f"OpenCV {meta['opencv']}, "
        f"{meta['cpus']} CPU, loadavg {la}, {meta['seconds']:.0f} s\n"
    )
    print("Vision agent, full songs @60 fps (µs per frame by stage):\n")
    print(
        "| chart | lvl | notes | frames | visible | render | act | step | loop FPS | "
        "sim+render FPS | act() FPS | worst frame ms | accuracy |"
    )
    print("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
    for r in rows:
        print(
            f"| {r['chart']} | {r['level']} | {r['notes']} | {r['frames']} | {stage_cells(r)} | "
            f"{r['fps']:.0f} | {r['simRenderFps']:.0f} | {r['actFps']:.0f} | "
            f"{r['worstFrameUs'] / 1e3:.1f} | {r['accuracy']:.2f}% |"
        )
    print("\nOracle policy (no agent): sim+render only\n")
    print("| chart | frames | visible | render | policy | step | sim+render FPS | accuracy |")
    print("|---|---:|---:|---:|---:|---:|---:|---:|")
    for r in oracle:
        print(
            f"| {r['chart']} | {r['frames']} | {stage_cells(r)} | {r['simRenderFps']:.0f} | "
            f"{r['accuracy']:.2f}% |"
        )
    print(f"\nScaling with chart length (first {SCALING_FRAMES} frames, synthetic charts):\n")
    print("| notes | agent | visible | render | act/policy | step | loop FPS | sim+render FPS |")
    print("|---:|---|---:|---:|---:|---:|---:|---:|")
    for r in scaling:
        print(
            f"| {r['notes']} | {r['agent']} | {stage_cells(r)} | {r['fps']:.0f} | "
            f"{r['simRenderFps']:.0f} |"
        )
    print(f"\nMicro: {json.dumps({k: round(v, 1) for k, v in micro.items()})}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
