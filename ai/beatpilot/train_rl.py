"""Train the tabular Q-learning BeatPilot agent (module P6).

Usage::

    cd ai && python -m beatpilot.train_rl --episodes 400

Pipeline:

1. Training charts are generated procedurally (random BPM / density / holds / lanes) so the agent
   never sees the built-in songs during training.
2. Each episode plays one chart through :class:`beatpilot.sim.Simulator` at 60 fps. Every frame the
   four lanes are treated as four transitions of a *shared* per-lane MDP (see
   :mod:`beatpilot.agents.rl`) and the Q-table is updated with per-lane rewards derived from that
   lane's judgment events (weight on hit, -1 on MISS, -0.05 on ghost press -- same values as the
   gymnasium env).
3. Every ``--eval-every`` episodes the greedy policy is evaluated on a fixed validation set; the
   curve (accuracy vs episode) is written to ``ai/results/rl_learning_curve.csv`` / ``.png``.
4. Finally the greedy policy is evaluated on held-out charts: ``charts/*.json`` when present,
   otherwise procedurally generated charts with unseen seeds.

Observation features are computed exactly like ``BeatPilotEnv(obs_mode="features")`` (next head
time-to-hit, its hold flag, active-hold flag), so the trained table plugs straight into
:meth:`RLAgent.act` on env observations.
"""

from __future__ import annotations

import argparse
import csv
import json
import time
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

from .agents.rl import (
    DEFAULT_Q_PATH,
    N_ACTIONS,
    N_STATES,
    NUM_LANES,
    TIME_CLIP_MS,
    QConfig,
    RLAgent,
    canonical_is_hold,
    encode_state,
    greedy_actions,
)
from .chart import Chart, Note, load_chart
from .rules import RULES
from .sim import Simulator

__all__ = [
    "GHOST_PENALTY",
    "MISS_PENALTY",
    "EpisodeResult",
    "TrainResult",
    "generate_training_chart",
    "lane_features",
    "run_episode",
    "evaluate",
    "load_heldout_charts",
    "train",
    "save_curve",
    "main",
]

AI_DIR: Path = Path(__file__).resolve().parents[1]
REPO_DIR: Path = AI_DIR.parent
RESULTS_DIR: Path = AI_DIR / "results"
CHARTS_DIR: Path = REPO_DIR / "charts"

GHOST_PENALTY: float = -0.05
MISS_PENALTY: float = -1.0
_WEIGHTS: dict[str, float] = {"PERFECT": 1.0, "GREAT": 0.7, "GOOD": 0.3, "MISS": 0.0}
try:  # mirror spec/rules.json when available
    _WEIGHTS.update({k: float(v) for k, v in dict(getattr(RULES, "weights", None) or {}).items()})
except (TypeError, ValueError):  # pragma: no cover - defensive against rules API variations
    pass
_LANE_GAP_MS: int = 60
_MIN_HOLD_MS: int = 100


# ----------------------------------------------------------------------------- charts
def generate_training_chart(seed: int, length_ms: int = 15000) -> Chart:
    """Generate a random, SPEC-valid chart for training.

    BPM (90-180), note density (8th/16th grid occupancy), hold ratio, chord ratio and length are all
    drawn from ``seed`` so episodes cover a broad range of timing situations.
    """
    rng = np.random.default_rng(seed)
    bpm = float(rng.integers(90, 181))
    beat = 60000.0 / bpm
    step = beat / float(rng.choice([2, 4], p=[0.6, 0.4]))
    density = float(rng.uniform(0.25, 0.8))
    hold_p = float(rng.uniform(0.0, 0.35))
    chord_p = float(rng.uniform(0.0, 0.25))
    lane_free = [0] * NUM_LANES  # earliest allowed head time per lane
    notes: list[Note] = []
    t = 1000.0
    while t < length_ms:
        ti = int(round(t))
        if rng.random() < density:
            k = 2 if rng.random() < chord_p else 1
            for lane in rng.permutation(NUM_LANES)[:k]:
                lane = int(lane)
                if ti <= lane_free[lane]:
                    continue
                if rng.random() < hold_p:
                    dur = int(max(_MIN_HOLD_MS, round(step * int(rng.integers(2, 9)))))
                    notes.append(Note(t=ti, lane=lane, type="hold", dur=dur))
                    lane_free[lane] = ti + dur + _LANE_GAP_MS
                else:
                    notes.append(Note(t=ti, lane=lane, type="tap", dur=0))
                    lane_free[lane] = ti + _LANE_GAP_MS
        t += step
    notes.sort(key=lambda n: (n.t, n.lane))
    meta = {
        "id": f"rl-train-{seed}",
        "title": f"RL Training {seed}",
        "artist": "BeatPilot procedural",
        "bpm": bpm,
        "offsetMs": 0,
        "level": 5,
        "lengthMs": int(length_ms + 1000),
        "audio": {"type": "synth", "seed": int(seed), "style": "train"},
    }
    return Chart(meta=meta, notes=notes)


def load_heldout_charts(charts_dir: Path = CHARTS_DIR) -> list[Chart]:
    """Load every built-in chart in ``charts_dir`` (``index.json`` excluded); [] if none/invalid."""
    out: list[Chart] = []
    if charts_dir.is_dir():
        for p in sorted(charts_dir.glob("*.json")):
            if p.name == "index.json":
                continue
            try:
                out.append(load_chart(p))
            except Exception as exc:  # noqa: BLE001 - skip charts other modules are still writing
                print(f"[train_rl] skipping {p.name}: {exc}")
    return out


# ----------------------------------------------------------------------------- features
def lane_features(sim: Simulator) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Per-lane ``(dt_ms, is_hold, holding)`` identical to the env ``features`` observation.

    ``dt_ms`` is the time-to-hit of the earliest unjudged head clipped to ±1000 ms (1000 when none);
    ``is_hold`` follows :func:`beatpilot.agents.rl.canonical_is_hold` (0 unless the head is strictly
    within 1000 ms), exactly what :func:`beatpilot.agents.rl.obs_to_lane_features` yields from an
    env observation.
    """
    eng = sim.engine
    now = sim.now
    dt = np.full(NUM_LANES, TIME_CLIP_MS)
    is_hold = np.zeros(NUM_LANES, dtype=bool)
    holding = np.zeros(NUM_LANES, dtype=bool)
    for lane in range(NUM_LANES):
        ns = eng.next_head(lane)
        if ns is not None:
            d = float(ns.note.t) - now
            if d <= TIME_CLIP_MS:
                dt[lane] = max(d, -TIME_CLIP_MS)
                is_hold[lane] = ns.note.type == "hold"
        holding[lane] = eng.active_hold(lane) is not None
    return dt, canonical_is_hold(dt, is_hold), holding


def _lane_rewards(events: Iterable[object], presses: np.ndarray) -> np.ndarray:
    """Per-lane reward for one frame: the env reward split by lane."""
    r = np.zeros(NUM_LANES)
    hit = np.zeros(NUM_LANES, dtype=bool)
    for ev in events:
        lane = int(ev.lane)  # type: ignore[attr-defined]
        j = str(ev.judgment)  # type: ignore[attr-defined]
        if not 0 <= lane < NUM_LANES:
            continue
        r[lane] += MISS_PENALTY if j == "MISS" else _WEIGHTS.get(j, 0.0)
        if ev.part == "head" and ev.delta is not None:  # type: ignore[attr-defined]
            hit[lane] = True
    r[presses & ~hit] += GHOST_PENALTY
    return r


# ----------------------------------------------------------------------------- episodes
@dataclass
class EpisodeResult:
    """Outcome of one played chart."""

    accuracy: float
    score: int
    total_reward: float
    frames: int
    counts: dict[str, int] = field(default_factory=dict)


def run_episode(
    chart: Chart,
    q: np.ndarray,
    epsilon: float = 0.0,
    lr: float = 0.0,
    gamma: float = 0.95,
    rng: np.random.Generator | None = None,
    learn: bool = False,
    fps: float = 60.0,
    key_cost: float = 0.0,
) -> EpisodeResult:
    """Play ``chart`` once with an (epsilon-)greedy policy over ``q``; optionally learn online.

    When ``learn`` is true, ``q`` is updated in place with one Q-learning step per lane per frame.
    ``key_cost`` is a small per-frame key-down penalty used as reward shaping during training;
    ``total_reward`` always reports the unshaped (env-equivalent) reward.
    """
    rng = rng if rng is not None else np.random.default_rng()
    sim = Simulator(chart, fps=fps)
    # Like BeatPilotEnv.reset(): process frame 0 with no keys, so every observation is taken at a
    # frame time and the chosen action takes effect on the *next* frame.
    sim.step([False] * NUM_LANES)
    keys = np.zeros(NUM_LANES, dtype=bool)
    dt, is_hold, holding = lane_features(sim)
    s = encode_state(dt, is_hold, holding, keys)
    total_reward = 0.0
    frames = 0
    max_frames = int((sim.end_ms + 3000) * fps / 1000.0) + 2
    while frames < max_frames:
        a = greedy_actions(q, s)
        if epsilon > 0.0:
            explore = rng.random(NUM_LANES) < epsilon
            if explore.any():
                a = np.where(explore, rng.integers(0, N_ACTIONS, NUM_LANES), a)
        new_keys = a.astype(bool)
        res = sim.step(new_keys.tolist())
        frames += 1
        # Ghost presses are detected from the press inputs the simulator actually delivered this
        # frame (an edge may be delivered a frame later, e.g. due to latency or time rounding).
        presses = np.zeros(NUM_LANES, dtype=bool)
        for inp in res.inputs:
            if inp.down and 0 <= inp.lane < NUM_LANES:
                presses[inp.lane] = True
        r = _lane_rewards(res.events, presses)
        total_reward += float(r.sum())
        if key_cost:
            r[new_keys] -= key_cost
        keys = new_keys
        dt, is_hold, holding = lane_features(sim)
        s2 = encode_state(dt, is_hold, holding, keys)
        if learn:
            target = r if res.done else r + gamma * q[s2].max(axis=1)
            td = target - q[s, a]
            np.add.at(q, (s, a), lr * td)
        s = s2
        if res.done:
            break
    sc = sim.score
    return EpisodeResult(
        accuracy=float(sc.accuracy),
        score=int(sc.score),
        total_reward=total_reward,
        frames=frames,
        counts=dict(sc.counts),
    )


def evaluate(q: np.ndarray, charts: Sequence[Chart]) -> float:
    """Mean greedy accuracy (%) over ``charts`` (weighted by judgment count)."""
    num = 0.0
    den = 0
    for c in charts:
        res = run_episode(c, q, epsilon=0.0, learn=False)
        n = sum(2 if n.type == "hold" else 1 for n in c.notes)
        num += res.accuracy * n
        den += n
    return num / den if den else 0.0


# ----------------------------------------------------------------------------- training
@dataclass
class TrainResult:
    """Artifacts of a training run."""

    q_table: np.ndarray
    curve: list[dict[str, float]]
    heldout_accuracy: float
    heldout_names: list[str]
    seconds: float


def train(
    charts: Sequence[Chart] | None = None,
    episodes: int = 400,
    seed: int = 0,
    config: QConfig | None = None,
    eval_every: int = 10,
    eval_charts: Sequence[Chart] | None = None,
    heldout: Sequence[Chart] | None = None,
    chart_length_ms: int = 15000,
    time_budget_s: float = 170.0,
    dense_until: int = 20,
    key_cost: float = 0.01,
    verbose: bool = True,
) -> TrainResult:
    """Train a shared per-lane Q-table.

    Args:
        charts: Training charts. ``None`` = a fresh procedural chart every episode.
        episodes: Number of training episodes.
        seed: RNG seed (exploration and procedural charts).
        config: Q-learning hyper-parameters.
        eval_every: Greedy evaluation interval (episodes) for the learning curve.
        eval_charts: Validation charts for the curve (default: 3 procedural charts, unseen seeds).
        heldout: Final held-out charts (default: ``charts/*.json`` or procedural fallback).
        chart_length_ms: Length of procedural training charts.
        time_budget_s: Stop early (and still evaluate) if training exceeds this wall time.
        key_cost: Per-frame key-down shaping penalty (training only; 0 disables).
        dense_until: Also evaluate after every one of the first ``dense_until`` episodes.
        verbose: Print progress.
    """
    cfg = config or QConfig()
    rng = np.random.default_rng(seed)
    q = np.zeros((N_STATES, N_ACTIONS), dtype=np.float64)
    if eval_charts is None:
        eval_charts = [generate_training_chart(10_000 + seed * 100 + i, 10000) for i in range(3)]
    t0 = time.perf_counter()
    curve: list[dict[str, float]] = []

    def record(ep: int, eps: float, lr: float, train_acc: float) -> None:
        acc = evaluate(q, eval_charts)
        curve.append(
            {
                "episode": ep,
                "epsilon": round(eps, 4),
                "lr": round(lr, 4),
                "train_accuracy": round(train_acc, 2),
                "eval_accuracy": round(acc, 2),
                "elapsed_s": round(time.perf_counter() - t0, 2),
            }
        )
        if verbose:
            print(
                f"[train_rl] ep {ep:4d}  eps {eps:.3f}  lr {lr:.3f}  "
                f"train {train_acc:6.2f}%  eval {acc:6.2f}%  ({time.perf_counter() - t0:.1f}s)"
            )

    record(0, cfg.epsilon(0.0), cfg.lr(0.0), 0.0)
    recent: list[float] = []
    for ep in range(1, episodes + 1):
        progress = (ep - 1) / max(episodes - 1, 1)
        eps, lr = cfg.epsilon(progress), cfg.lr(progress)
        chart = (
            charts[int(rng.integers(len(charts)))]
            if charts
            else generate_training_chart(int(rng.integers(0, 1_000_000)) * 2 + 1, chart_length_ms)
        )
        res = run_episode(
            chart, q, epsilon=eps, lr=lr, gamma=cfg.gamma, rng=rng, learn=True, key_cost=key_cost
        )
        recent.append(res.accuracy)
        over_budget = time.perf_counter() - t0 > time_budget_s
        dense = ep <= dense_until  # evaluate every episode early on to show the rise from 0 %
        if dense or ep % eval_every == 0 or ep == episodes or over_budget:
            record(ep, eps, lr, float(np.mean(recent)))
            recent = []
        if over_budget:
            if verbose:
                print(f"[train_rl] time budget {time_budget_s:.0f}s reached at episode {ep}")
            break

    if heldout is None:
        heldout = load_heldout_charts()
        if not heldout:
            heldout = [generate_training_chart(900_000 + i * 2, 30000) for i in range(4)]
    names = [str(c.meta.get("id", "?")) for c in heldout]
    held_acc = evaluate(q, heldout)
    return TrainResult(
        q_table=q,
        curve=curve,
        heldout_accuracy=held_acc,
        heldout_names=names,
        seconds=time.perf_counter() - t0,
    )


# ----------------------------------------------------------------------------- outputs
#: Dark chart theme (validated default palette, dark-mode steps on a #191919 surface).
_SURFACE = "#191919"
_TEXT = "#efefef"
_TEXT_2 = "#9c9c9c"
_GRID = "#383838"
_SERIES_1 = "#338ced"  # greedy validation accuracy
_SERIES_2 = "#e76624"  # epsilon-greedy training accuracy


def save_curve(
    curve: Sequence[dict[str, float]],
    csv_path: Path,
    png_path: Path | None = None,
    heldout_accuracy: float | None = None,
    heldout_label: str = "held-out charts",
) -> None:
    """Write the learning curve as CSV and (if matplotlib is available) a dark-themed PNG plot.

    The PNG has two stacked panels sharing the episode axis (no dual y-axis): accuracy on top
    (greedy validation + epsilon-greedy training; held-out result in the subtitle), exploration
    rate below.
    """
    csv_path.parent.mkdir(parents=True, exist_ok=True)
    fields = ["episode", "epsilon", "lr", "train_accuracy", "eval_accuracy", "elapsed_s"]
    with csv_path.open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fields)
        w.writeheader()
        for row in curve:
            w.writerow({k: row[k] for k in fields})
    if png_path is None or not curve:
        return
    try:
        import matplotlib

        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
    except ImportError:  # pragma: no cover
        return
    ep = [float(r["episode"]) for r in curve]
    ev = [float(r["eval_accuracy"]) for r in curve]
    tr_ep = ep[1:]
    tr = [float(r["train_accuracy"]) for r in curve][1:]
    eps = [float(r["epsilon"]) for r in curve]
    rc: dict[str, Any] = {
        "figure.facecolor": _SURFACE,
        "axes.facecolor": _SURFACE,
        "savefig.facecolor": _SURFACE,
        "axes.edgecolor": _GRID,
        "axes.labelcolor": _TEXT_2,
        "text.color": _TEXT,
        "xtick.color": _TEXT_2,
        "ytick.color": _TEXT_2,
        "grid.color": _GRID,
        "font.size": 9,
    }
    with plt.rc_context(rc):  # type: ignore[arg-type]
        fig, (ax, axe) = plt.subplots(
            2,
            1,
            figsize=(8, 5),
            dpi=130,
            sharex=True,
            gridspec_kw={"height_ratios": [3.2, 1], "hspace": 0.12},
        )
        if tr:
            ax.plot(tr_ep, tr, color=_SERIES_2, lw=1.5, alpha=0.9, label="training (ε-greedy)")
        ax.plot(ep, ev, color=_SERIES_1, lw=2, label="validation (greedy)")
        ax.plot([ep[-1]], [ev[-1]], "o", ms=8, color=_SERIES_1, mec=_SURFACE, mew=2)
        ax.annotate(
            f"{ev[-1]:.1f}%",
            (ep[-1], ev[-1]),
            xytext=(-8, 7),
            textcoords="offset points",
            ha="right",
            color=_TEXT,
            fontsize=9,
        )
        ax.set_ylim(0, 112)
        ax.set_yticks([0, 20, 40, 60, 80, 100])
        ax.set_ylabel("accuracy (%)")
        ax.set_title(
            "BeatPilot tabular Q-learning: learning curve",
            loc="left",
            fontsize=12,
            color=_TEXT,
            pad=18,
        )
        if heldout_accuracy is not None:
            ax.text(
                0.0,
                1.02,
                f"{heldout_label}: {heldout_accuracy:.2f}% accuracy (greedy, unseen)",
                transform=ax.transAxes,
                color=_TEXT_2,
                fontsize=8.5,
            )
        ax.legend(loc="lower right", frameon=False, labelcolor=_TEXT)
        axe.plot(ep, eps, color=_TEXT_2, lw=1.5)
        axe.set_ylim(0, 1.05)
        axe.set_ylabel("ε (explore)")
        axe.set_xlabel("training episode")
        for a in (ax, axe):
            a.grid(axis="y", lw=0.6)
            a.spines[["top", "right"]].set_visible(False)
            a.set_xlim(0, max(ep[-1], 1.0))
        fig.subplots_adjust(left=0.09, right=0.97, top=0.9, bottom=0.11)
        png_path.parent.mkdir(parents=True, exist_ok=True)
        fig.savefig(png_path)
        plt.close(fig)


def main(argv: Sequence[str] | None = None) -> TrainResult:
    """CLI entry point: ``python -m beatpilot.train_rl --episodes N``."""
    p = argparse.ArgumentParser(description="Train the BeatPilot tabular Q-learning agent.")
    p.add_argument("--episodes", type=int, default=400, help="training episodes (default 400)")
    p.add_argument("--seed", type=int, default=0)
    p.add_argument("--eval-every", type=int, default=10)
    p.add_argument("--out", type=Path, default=DEFAULT_Q_PATH, help="Q-table output (.npy)")
    p.add_argument("--results", type=Path, default=RESULTS_DIR, help="results directory")
    p.add_argument("--time-budget", type=float, default=170.0, help="max training seconds")
    p.add_argument("--quiet", action="store_true")
    args = p.parse_args(argv)

    result = train(
        episodes=args.episodes,
        seed=args.seed,
        eval_every=args.eval_every,
        time_budget_s=args.time_budget,
        verbose=not args.quiet,
    )
    RLAgent(result.q_table).save(args.out)
    save_curve(
        result.curve,
        args.results / "rl_learning_curve.csv",
        args.results / "rl_learning_curve.png",
        heldout_accuracy=result.heldout_accuracy,
        heldout_label=f"held-out ({len(result.heldout_names)} charts)",
    )
    per_chart = {
        str(c.meta.get("id", "?")): round(evaluate(result.q_table, [c]), 2)
        for c in (load_heldout_charts() or [])
    }
    summary = {
        "episodes": result.curve[-1]["episode"] if result.curve else 0,
        "train_seconds": round(result.seconds, 1),
        "initial_eval_accuracy": result.curve[0]["eval_accuracy"] if result.curve else 0.0,
        "final_eval_accuracy": result.curve[-1]["eval_accuracy"] if result.curve else 0.0,
        "heldout_accuracy": round(result.heldout_accuracy, 2),
        "heldout_charts": result.heldout_names,
        "heldout_per_chart": per_chart,
    }
    (args.results / "rl_summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(f"[train_rl] saved Q-table -> {args.out}")
    print(f"[train_rl] held-out charts: {', '.join(result.heldout_names)}")
    print(
        f"[train_rl] FINAL held-out accuracy: {result.heldout_accuracy:.2f}% "
        f"(trained {result.seconds:.1f}s)"
    )
    return result


if __name__ == "__main__":
    main()
