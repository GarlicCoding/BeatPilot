#!/usr/bin/env python3
"""Benchmark every BeatPilot AI player on every built-in chart.

Players
-------
* ``autoplay`` - perfect baseline that reads the chart and presses on the frame closest to each note
  (upper bound for a frame-quantized player).
* ``vision``   - :class:`beatpilot.agents.vision.VisionAgent`, pixels only. Full grid of frame rate
  (30 / 60 / 120 fps) x input latency (0 / 16 / 33 ms, agent told the latency), plus 16 / 33 ms at
  60 fps *without* compensation to show why compensation matters.
* ``rl``       - :class:`beatpilot.agents.rl.RLAgent` with ``ai/models/q_table.npy`` (skipped if the
  model has not been trained yet).

All runs use the deterministic :class:`beatpilot.sim.Simulator`, so results are reproducible.

Outputs: ``docs/RESULTS.md`` (markdown tables), ``docs/media/benchmark.png`` (bar chart),
``docs/media/benchmark.json`` (raw numbers) and the results block between the
``<!-- RESULTS:START -->`` / ``<!-- RESULTS:END -->`` markers of ``README.md`` and ``README.ko.md``.

Usage::

    python scripts/benchmark.py              # full sweep (uses 2 worker processes)
    python scripts/benchmark.py --quick      # 60 fps only, no latency sweep
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import sys
import time
from concurrent.futures import ProcessPoolExecutor
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ai"))

DOCS = ROOT / "docs"
MEDIA = DOCS / "media"
CHARTS_DIR = ROOT / "charts"
Q_PATH = ROOT / "ai" / "models" / "q_table.npy"
LANES = 4


@dataclass(frozen=True)
class Config:
    """One benchmark run: ``player`` on ``chart`` with the given timing conditions."""

    player: str  # autoplay | vision | rl
    chart: str  # chart id
    fps: int = 60
    latency_ms: float = 0.0  # real input latency inside the simulator
    compensate: bool = True  # vision only: does the agent know the latency?

    @property
    def label(self) -> str:
        if self.player != "vision":
            return f"{self.player} ({self.fps} fps)"
        lat = f", {self.latency_ms:g} ms latency" if self.latency_ms else ""
        comp = (
            "" if not self.latency_ms else (" compensated" if self.compensate else " uncompensated")
        )
        return f"vision ({self.fps} fps{lat}{comp})"


@dataclass
class Result:
    config: Config
    title: str
    level: int
    bpm: float
    accuracy: float
    score: int
    max_combo: int
    misses: int
    total: int
    counts: dict[str, int]
    seconds: float


# ----------------------------------------------------------------------------- players
def _chart_path(chart_id: str) -> Path:
    return CHARTS_DIR / f"{chart_id}.json"


def _autoplay_actions(notes: list[Any], now: float, frame_ms: float) -> list[bool]:
    """Desired key state of a perfect bot: press on the frame nearest to each note head."""
    keys = [False] * LANES
    for n in notes:
        t = float(n.t)
        if t - frame_ms / 2 > now:
            break  # notes are sorted by time
        dur = float(n.dur or 0) if n.type == "hold" else 0.0
        release = t + (dur if dur else 40.0)
        if t - frame_ms / 2 <= now < release:
            keys[int(n.lane)] = True
    return keys


def _run_autoplay(chart: Any, cfg: Config) -> Any:
    from beatpilot.sim import Simulator

    sim = Simulator(chart, fps=cfg.fps, input_latency_ms=cfg.latency_ms)
    sim.reset()
    frame_ms = 1000.0 / cfg.fps
    notes = sorted(chart.notes, key=lambda n: (n.t, n.lane))
    while True:
        now = sim.frame * frame_ms
        if sim.step(_autoplay_actions(notes, now, frame_ms)).done:
            return sim.score


def _run_vision(chart: Any, cfg: Config) -> Any:
    from beatpilot.agents.vision import VisionAgent
    from beatpilot.render import render_frame
    from beatpilot.sim import Simulator

    speed = 0.6
    sim = Simulator(chart, speed=speed, fps=cfg.fps, input_latency_ms=cfg.latency_ms)
    sim.reset()
    agent = VisionAgent(latency_ms=cfg.latency_ms if cfg.compensate else 0.0)
    agent.reset()
    frame_ms = 1000.0 / cfg.fps
    pressed = [False] * LANES
    while True:
        now = sim.frame * frame_ms
        frame = render_frame(sim.visible_notes(), now, speed=speed, pressed=pressed)
        pressed = list(agent.act(frame, now))
        if sim.step(pressed).done:
            return sim.score


def _run_rl(chart: Any, cfg: Config) -> Any:
    from beatpilot.agents.rl import RLAgent
    from beatpilot.env import BeatPilotEnv

    env = BeatPilotEnv(
        chart, obs_mode="features", fps=cfg.fps, input_latency_ms=int(cfg.latency_ms)
    )
    agent = RLAgent.load(Q_PATH)
    obs, _ = env.reset(seed=0)
    agent.reset()
    while True:
        obs, _r, term, trunc, _info = env.step(agent.act(obs))
        if term or trunc:
            assert env.sim is not None
            return env.sim.score


RUNNERS = {"autoplay": _run_autoplay, "vision": _run_vision, "rl": _run_rl}


def run_one(cfg: Config) -> Result:
    """Run a single configuration (executed in a worker process)."""
    from beatpilot.chart import load_chart

    chart = load_chart(_chart_path(cfg.chart))
    t0 = time.perf_counter()
    sc = RUNNERS[cfg.player](chart, cfg)
    counts = {k: int(v) for k, v in dict(sc.counts).items()}
    return Result(
        config=cfg,
        title=str(chart.meta.get("title", cfg.chart)),
        level=int(chart.meta.get("level", 0)),
        bpm=float(chart.meta.get("bpm", 0)),
        accuracy=float(sc.accuracy),
        score=int(sc.score),
        max_combo=int(sc.max_combo),
        misses=int(counts.get("MISS", 0)),
        total=int(sc.total),
        counts=counts,
        seconds=time.perf_counter() - t0,
    )


# ----------------------------------------------------------------------------- reporting
def _chart_ids() -> list[str]:
    index = json.loads((CHARTS_DIR / "index.json").read_text(encoding="utf-8"))
    return [c["id"] for c in sorted(index, key=lambda c: c.get("level", 0))]


def build_configs(chart_ids: list[str], quick: bool, with_rl: bool) -> list[Config]:
    cfgs: list[Config] = []
    for cid in chart_ids:
        cfgs.append(Config("autoplay", cid, 60))
        cfgs.append(Config("vision", cid, 60))
        if with_rl:
            cfgs.append(Config("rl", cid, 60))
        if quick:
            continue
        for fps in FPS_SWEEP:
            for lat in LATENCY_SWEEP:
                if (fps, lat) != (60, 0.0):
                    cfgs.append(Config("vision", cid, fps, lat, True))
        for lat in LATENCY_SWEEP[1:]:
            cfgs.append(Config("vision", cid, 60, lat, False))
    return cfgs


FPS_SWEEP = (30, 60, 120)
LATENCY_SWEEP = (0.0, 16.0, 33.0)


def _bpm(r: Result) -> str:
    return f"{r.bpm:g}"


def _row(r: Result) -> str:
    return (
        f"| {r.title} | {r.level} | {_bpm(r)} | {r.misses} | {r.accuracy:.2f}% | {r.score:,} | "
        f"{r.max_combo} / {r.total} |"
    )


TABLE_HEAD = (
    "| Song | Level | BPM | Misses | Accuracy | Score | Max combo / judgments |\n"
    "|---|---:|---:|---:|---:|---:|---:|"
)


def _mean(xs: list[float]) -> float:
    return sum(xs) / len(xs) if xs else float("nan")


def _label_order() -> list[str]:
    order = ["autoplay (60 fps)"]
    for fps in FPS_SWEEP:
        for lat in LATENCY_SWEEP:
            order.append(Config("vision", "", fps, lat, True).label)
    order += [Config("vision", "", 60, lat, False).label for lat in LATENCY_SWEEP[1:]]
    order.append("rl (60 fps)")
    return order


def summary_rows(results: list[Result]) -> list[tuple[str, float, int, int]]:
    """(label, mean accuracy, total misses, total judgments) per configuration label."""
    groups: dict[str, list[Result]] = {}
    for r in results:
        groups.setdefault(r.config.label, []).append(r)
    order = _label_order()
    out = []
    for label in order + [k for k in groups if k not in order]:
        rs = groups.get(label)
        if rs:
            out.append(
                (
                    label,
                    _mean([r.accuracy for r in rs]),
                    sum(r.misses for r in rs),
                    sum(r.total for r in rs),
                )
            )
    return out


MAIN_PLAYERS = (
    ("autoplay (60 fps)", "Autoplay"),
    ("vision (60 fps)", "Vision"),
    ("rl (60 fps)", "RL"),
)


def headline_table(results: list[Result], korean: bool = False) -> list[str]:
    """Per-song table of the three main players (60 fps, no latency): misses and accuracy."""
    lookup = {(r.config.label, r.config.chart): r for r in results}
    players = [(k, n) for k, n in MAIN_PLAYERS if any(r.config.label == k for r in results)]
    charts = sorted({(r.level, r.config.chart, r.title, r.bpm) for r in results})
    if korean:
        names = {"Autoplay": "오토플레이", "Vision": "비전 AI", "RL": "강화학습 AI"}
        head = (
            "| 곡 | 레벨 | BPM | "
            + " | ".join(f"{names[n]} 미스 / 정확도" for _k, n in players)
            + " |"
        )
    else:
        head = (
            "| Song | Level | BPM | "
            + " | ".join(f"{n} misses / accuracy" for _k, n in players)
            + " |"
        )
    lines = [head, "|---|---:|---:|" + "---:|" * len(players)]
    for level, cid, title, bpm in charts:
        cells = []
        for key, _n in players:
            r = lookup.get((key, cid))
            cells.append(f"{r.misses} / {r.accuracy:.2f}%" if r else "–")
        lines.append(f"| {title} | {level} | {bpm:g} | " + " | ".join(cells) + " |")
    return lines


def vision_grid_table(results: list[Result], korean: bool = False) -> list[str]:
    """Vision agent: mean accuracy (total misses) over all charts, fps x compensated latency."""
    cell: dict[tuple[int, float], list[Result]] = {}
    for r in results:
        c = r.config
        if c.player == "vision" and (c.compensate or not c.latency_ms):
            cell.setdefault((c.fps, c.latency_ms), []).append(r)
    if not cell:
        return []
    lats = [lat for lat in LATENCY_SWEEP if any(k[1] == lat for k in cell)]
    fpss = [f for f in FPS_SWEEP if any(k[0] == f for k in cell)]
    miss_fmt = "미스 {}" if korean else "{} miss"
    if korean:
        head = "| 프레임레이트 | " + " | ".join(f"입력 지연 {lat:g} ms" for lat in lats) + " |"
    else:
        head = "| Frame rate | " + " | ".join(f"{lat:g} ms latency" for lat in lats) + " |"
    lines = [head, "|---|" + "---:|" * len(lats)]
    for fps in fpss:
        cells = []
        for lat in lats:
            rs = cell.get((fps, lat))
            cells.append(
                f"{_mean([r.accuracy for r in rs]):.2f}%"
                f" ({miss_fmt.format(sum(r.misses for r in rs))})"
                if rs
                else "–"
            )
        lines.append(f"| {fps} fps | " + " | ".join(cells) + " |")
    return lines


def uncompensated_rows(results: list[Result]) -> list[tuple[float, str, str, str]]:
    """Rows ``(latency, compensated, uncompensated, uncompensated judgment counts)`` at 60 fps."""

    def cell(rs: list[Result]) -> str:
        return f"{_mean([r.accuracy for r in rs]):.2f}% ({sum(r.misses for r in rs)} miss)"

    out = []
    for lat in LATENCY_SWEEP[1:]:
        comp = [r for r in results if r.config.label == Config("vision", "", 60, lat, True).label]
        unc = [r for r in results if r.config.label == Config("vision", "", 60, lat, False).label]
        if comp and unc:
            counts = {k: sum(r.counts.get(k, 0) for r in unc) for k in WEIGHT_ORDER}
            judged = " / ".join(f"{counts[k]}" for k in WEIGHT_ORDER)
            out.append((lat, cell(comp), cell(unc), judged))
    return out


WEIGHT_ORDER = ("PERFECT", "GREAT", "GOOD", "MISS")


def write_markdown(results: list[Result], elapsed: float, rl_note: str) -> str:
    by_label: dict[str, list[Result]] = {}
    for r in results:
        by_label.setdefault(r.config.label, []).append(r)
    lines = [
        "# BeatPilot Benchmark Results",
        "",
        "Generated by `python scripts/benchmark.py`. Every run uses the deterministic Python",
        "simulator (`ai/beatpilot/sim.py`) with the exact judgment rules of `docs/SPEC.md`, so the",
        "numbers are reproducible. Judgment windows: PERFECT ±35 ms, GREAT ±70 ms, GOOD ±110 ms.",
        "Accuracy = 100 × Σweight / judgments (PERFECT 1.0, GREAT 0.7, GOOD 0.3, MISS 0); a hold",
        "counts as two judgments (head + tail).",
        "",
        f"Machine: {platform.system()} {platform.machine()}, {os.cpu_count()} CPU cores, no GPU; "
        f"Python {platform.python_version()}. Total benchmark time: {elapsed / 60:.1f} min "
        f"({len(results)} runs).",
        "",
        "![Benchmark chart](media/benchmark.png)",
        "",
        "## Main result: three players on the five built-in songs (60 fps, no input latency)",
        "",
        *headline_table(results),
        "",
        "- **Autoplay** reads the chart and presses on the frame nearest to each note: the upper",
        "  bound for a player limited to a 60 fps frame grid.",
        "- **Vision** sees only the rendered 480×720 frame and the clock — never the chart.",
        "- **RL** is the tabular Q-learning agent playing from the 20-value feature observation;",
        "  it was trained on procedurally generated charts, so all five songs are unseen data.",
    ]
    grid = vision_grid_table(results)
    if grid:
        lines += [
            "",
            "## Vision agent: frame rate × input latency",
            "",
            "Mean accuracy over the five songs (total misses in brackets). *Latency* is a real",
            "delay inside the simulator between the agent's key press and the game receiving it;",
            "here the agent is told the latency and presses earlier (compensation).",
            "",
            *grid,
        ]
    unc = uncompensated_rows(results)
    if unc:
        lines += [
            "",
            "Without compensation (60 fps) every press reaches the game late by the full",
            "latency. Whether a late press still scores PERFECT (±35 ms) depends on where the",
            "note falls between two frames (±8.3 ms at 60 fps), so the cost shows up as GREATs",
            "on some songs and not on others:",
            "",
            "| Latency | Compensated | Uncompensated | Uncomp. PERFECT / GREAT / GOOD / MISS |",
            "|---|---:|---:|---:|",
        ]
        lines += [f"| {lat:g} ms | {c} | {u} | {j} |" for lat, c, u, j in unc]
    lines += [
        "",
        "## Summary of all conditions (mean over all songs)",
        "",
        "| Player / condition | Mean accuracy | Misses (all songs) | Judgments |",
        "|---|---:|---:|---:|",
    ]
    for label, acc, miss, tot in summary_rows(results):
        lines.append(f"| {label} | {acc:.2f}% | {miss} | {tot} |")
    if rl_note:
        lines += ["", f"> {rl_note}"]
    lines += ["", "## Per-song results", ""]
    for label, _a, _m, _t in summary_rows(results):
        lines += [f"### {label}", "", TABLE_HEAD]
        lines += [_row(r) for r in sorted(by_label[label], key=lambda r: r.level)]
        lines.append("")
    lines += [
        "## Related evaluations",
        "",
        "- Vision agent robustness (scroll speed, frame rate, latency):",
        "  [`ai/results/vision_eval.md`](../ai/results/vision_eval.md)",
        "- RL training summary and learning curve:",
        "  [`ai/results/rl_summary.json`](../ai/results/rl_summary.json),",
        "  [`media/rl_learning_curve.png`](media/rl_learning_curve.png)",
        "- Auto-charter onset F1 and tempo error:",
        "  [`ai/results/charter_eval.md`](../ai/results/charter_eval.md)",
        "- Web ↔ Python renderer pixel parity: [`PARITY.md`](PARITY.md)",
        "",
        "## How to reproduce",
        "",
        "```bash",
        'pip install -e "ai[dev]"',
        "python -m beatpilot.train_rl      # optional: retrains ai/models/q_table.npy",
        "python scripts/benchmark.py       # add --quick for the 60 fps runs only",
        "```",
        "",
    ]
    return "\n".join(lines)


START_MARK, END_MARK = "<!-- RESULTS:START -->", "<!-- RESULTS:END -->"


def readme_block(results: list[Result], korean: bool) -> str:
    """Compact results block for the READMEs (headline table + vision grid)."""
    if korean:
        lines = [
            "기본 수록곡 5곡, 60 fps, 입력 지연 0 ms 기준 (`python scripts/benchmark.py`로 생성):",
            "",
            *headline_table(results, korean=True),
        ]
        grid = vision_grid_table(results, korean=True)
        if grid:
            lines += [
                "",
                "비전 AI의 프레임레이트 × 입력 지연별 평균 정확도"
                " (지연 보정 사용, 괄호는 5곡 합계 미스):",
                "",
                *grid,
            ]
        lines += ["", "전체 표와 측정 조건: [docs/RESULTS.md](docs/RESULTS.md)"]
    else:
        lines = [
            "Five built-in songs, 60 fps, 0 ms input latency"
            " (generated by `python scripts/benchmark.py`):",
            "",
            *headline_table(results),
        ]
        grid = vision_grid_table(results)
        if grid:
            lines += [
                "",
                "Vision agent mean accuracy by frame rate × input latency"
                " (latency-compensated; total misses over 5 songs):",
                "",
                *grid,
            ]
        lines += ["", "Full tables and methodology: [docs/RESULTS.md](docs/RESULTS.md)"]
    return "\n".join(lines)


def update_readme(path: Path, block: str) -> bool:
    """Replace the text between the RESULTS markers of ``path`` (False if they are missing)."""
    if not path.exists():
        return False
    text = path.read_text(encoding="utf-8")
    i, j = text.find(START_MARK), text.find(END_MARK)
    if i < 0 or j < i:
        return False
    path.write_text(text[: i + len(START_MARK)] + "\n" + block + "\n" + text[j:], encoding="utf-8")
    return True


def plot(results: list[Result], path: Path) -> None:
    """Left: accuracy per song for the three main players. Right: vision agent fps x latency."""
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    charts = sorted({(r.level, r.title, r.bpm) for r in results})
    series = [
        ("autoplay (60 fps)", "Autoplay (perfect baseline)", "#9aa5b1"),
        ("vision (60 fps)", "Vision agent (pixels only)", "#2a78d6"),
        ("rl (60 fps)", "RL agent (Q-learning)", "#e8803a"),
    ]
    series = [s for s in series if any(r.config.label == s[0] for r in results)]
    lookup = {(r.config.label, r.title): r for r in results}

    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(12.5, 5.4), gridspec_kw={"width_ratios": [3, 2]})
    width = 0.8 / max(1, len(series))
    lows = [100.0]
    for i, (key, name, color) in enumerate(series):
        xs = [j + (i - (len(series) - 1) / 2) * width for j in range(len(charts))]
        rs = [lookup.get((key, title)) for _lv, title, _b in charts]
        ys = [r.accuracy if r else 0.0 for r in rs]
        lows += ys
        ax1.bar(xs, ys, width * 0.92, label=name, color=color)
        for x, r in zip(xs, rs, strict=True):
            if r is not None and r.misses:
                ax1.text(
                    x,
                    r.accuracy,
                    f"{r.misses}",
                    ha="center",
                    va="bottom",
                    fontsize=6.5,
                    color="#444",
                )
    ax1.set_xticks(range(len(charts)))
    ax1.set_xticklabels([f"{t}\nLv {lv} · {b:g} BPM" for lv, t, b in charts], fontsize=8)
    ax1.set_ylabel("Accuracy (%)")
    ax1.set_title("Accuracy per song, 60 fps (numbers = misses)", loc="left", fontsize=11)
    ax1.set_ylim(max(0.0, min(90.0, min(lows) - 3)), 100.6)
    ax1.legend(fontsize=8, loc="upper center", bbox_to_anchor=(0.5, -0.17), ncol=3, frameon=False)

    grid: dict[tuple[int, float], list[float]] = {}
    unc: dict[float, list[float]] = {}
    for r in results:
        c = r.config
        if c.player != "vision":
            continue
        if c.compensate or not c.latency_ms:
            grid.setdefault((c.fps, c.latency_ms), []).append(r.accuracy)
        else:
            unc.setdefault(c.latency_ms, []).append(r.accuracy)
    if grid:
        fps_colors = {30: "#9ec5f0", 60: "#2a78d6", 120: "#123f7a"}
        fpss = [f for f in FPS_SWEEP if any(k[0] == f for k in grid)]
        lats = [lat for lat in LATENCY_SWEEP if any(k[1] == lat for k in grid)]
        n = len(fpss) + (1 if unc else 0)
        w = 0.8 / n
        vals: list[float] = []
        for i, fps in enumerate(fpss):
            xs = [j + (i - (n - 1) / 2) * w for j in range(len(lats))]
            ys = [_mean(grid.get((fps, lat), [])) for lat in lats]
            vals += ys
            ax2.bar(
                xs,
                ys,
                w * 0.92,
                color=fps_colors.get(fps, "#2a78d6"),
                label=f"{fps} fps, compensated",
            )
        if unc:
            i = len(fpss)
            xs = [j + (i - (n - 1) / 2) * w for j, lat in enumerate(lats) if lat in unc]
            ys = [_mean(unc[lat]) for lat in lats if lat in unc]
            vals += ys
            ax2.bar(xs, ys, w * 0.92, color="#c0392b", label="60 fps, uncompensated")
        ax2.set_xticks(range(len(lats)))
        ax2.set_xticklabels([f"{lat:g} ms" for lat in lats])
        ax2.set_xlabel("Input latency")
        ax2.set_ylabel("Mean accuracy, 5 songs (%)")
        finite = [v for v in vals if v == v]
        ax2.set_ylim(max(0.0, min(90.0, min(finite + [100.0]) - 3)), 100.6)
        ax2.set_title("Vision agent: frame rate × latency", loc="left", fontsize=11)
        ax2.legend(
            fontsize=7.5, loc="upper center", bbox_to_anchor=(0.5, -0.17), ncol=2, frameon=False
        )
    for ax in (ax1, ax2):
        for side in ("top", "right"):
            ax.spines[side].set_visible(False)
        ax.grid(axis="y", alpha=0.25)
        ax.set_axisbelow(True)
    fig.tight_layout()
    path.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(path, dpi=110)
    plt.close(fig)


def load_results(path: Path) -> list[Result]:
    """Read results previously written to ``benchmark.json`` (for ``--from-json``)."""
    out = []
    for d in json.loads(path.read_text(encoding="utf-8")):
        d = dict(d)
        d.pop("label", None)
        d["config"] = Config(**d["config"])
        out.append(Result(**d))
    return out


def write_reports(
    results: list[Result], out: Path, elapsed: float, rl_note: str, readme: bool
) -> None:
    """Write benchmark.json, benchmark.png, RESULTS.md and (optionally) the README blocks."""
    MEDIA.mkdir(parents=True, exist_ok=True)
    raw = [dict(asdict(r), label=r.config.label) for r in results]
    (MEDIA / "benchmark.json").write_text(json.dumps(raw, indent=1), encoding="utf-8")
    plot(results, MEDIA / "benchmark.png")
    out.write_text(write_markdown(results, elapsed, rl_note), encoding="utf-8")
    if readme:
        for name, ko in (("README.md", False), ("README.ko.md", True)):
            if update_readme(ROOT / name, readme_block(results, ko)):
                print(f"updated results block in {name}")
    print(f"wrote {out}, {MEDIA / 'benchmark.png'}, {MEDIA / 'benchmark.json'}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument(
        "--quick", action="store_true", help="60 fps only, no frame-rate / latency sweep"
    )
    ap.add_argument("--workers", type=int, default=2)
    ap.add_argument("--charts", nargs="*", help="chart ids (default: all in charts/index.json)")
    ap.add_argument("--out", type=Path, default=DOCS / "RESULTS.md")
    ap.add_argument(
        "--no-readme", action="store_true", help="do not touch the README results blocks"
    )
    ap.add_argument(
        "--from-json",
        type=Path,
        metavar="PATH",
        help="rebuild the reports from a saved benchmark.json instead of running",
    )
    ap.add_argument(
        "--elapsed-min", type=float, default=0.0, help="with --from-json: run time to report"
    )
    args = ap.parse_args(argv)

    with_rl = Q_PATH.exists()
    rl_note = (
        ""
        if with_rl
        else "The RL agent was skipped: `ai/models/q_table.npy` not found"
        " (run `python -m beatpilot.train_rl`)."
    )
    readme = not args.no_readme and not args.charts and not args.quick

    if args.from_json:
        write_reports(
            load_results(args.from_json), args.out, args.elapsed_min * 60.0, rl_note, readme
        )
        return 0

    chart_ids = args.charts or _chart_ids()
    cfgs = build_configs(chart_ids, args.quick, with_rl)
    # Longest runs first for better load balancing.
    cfgs.sort(key=lambda c: -(c.fps * (3 if c.player == "vision" else 1)))
    print(
        f"running {len(cfgs)} configurations on {len(chart_ids)} charts with {args.workers} workers"
    )

    t0 = time.perf_counter()
    results: list[Result] = []
    with ProcessPoolExecutor(max_workers=args.workers) as ex:
        for r in ex.map(run_one, cfgs):
            results.append(r)
            print(
                f"  {r.config.label:<48} {r.title:<22} acc {r.accuracy:6.2f}%"
                f"  miss {r.misses:4d}  ({r.seconds:.0f}s)"
            )
    elapsed = time.perf_counter() - t0
    write_reports(results, args.out, elapsed, rl_note, readme)
    print(f"done in {elapsed:.0f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
