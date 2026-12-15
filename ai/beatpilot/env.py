"""Gymnasium environment for BeatPilot (module P3).

:class:`BeatPilotEnv` wraps the frame-stepped :class:`beatpilot.sim.Simulator` so that
reinforcement-learning agents can play BeatPilot charts through the standard
``gymnasium.Env`` API.

Observation modes
-----------------
``obs_mode="features"`` (default)
    ``Box(low=-1, high=1, shape=(20,), dtype=float32)``. Four blocks of five values, one
    block per lane ``L`` (offset ``5 * L``)::

        [5L + 0]  time-to-hit of the next unjudged note head, ms / 1000, clipped to [-1, 1]
        [5L + 1]  1.0 if that note is a hold, else 0.0
        [5L + 2]  time-to-hit of the second-next unjudged note head (same normalisation)
        [5L + 3]  1.0 if that second note is a hold, else 0.0
        [5L + 4]  1.0 if a hold in this lane is currently active (being held), else 0.0

    ``time-to-hit = note.t - now`` (positive = note still approaching). Missing notes
    (none left, or further than 1000 ms away) are encoded as time ``1.0`` and is_hold ``0``.
    The constants ``FEATURES_PER_LANE`` / ``FEATURE_*`` export these offsets.

``obs_mode="pixels"``
    ``Box(0, 255, shape=(H, W, 3), dtype=uint8)`` BGR frame produced by
    :func:`beatpilot.render.render_frame` (default full resolution 720x480, optionally
    resized with ``pixel_size=(H, W)``).

Action
------
``MultiBinary(4)``: desired key-down state for each lane during the next frame. Press and
release edges are turned into input events by the simulator.

Timing: an observation describes the state after the simulator frame at ``info["now"]``;
the action passed to the next :meth:`BeatPilotEnv.step` takes effect at the following frame,
``now + 1000 / fps`` ms (``reset`` processes frame 0 with no keys pressed).

Reward
------
Per judgment event: its weight from ``spec/rules.json`` (PERFECT 1.0, GREAT 0.7, GOOD 0.3),
``-1`` for every MISS (head or tail), and ``-0.05`` for every ghost press (a key-down edge
that did not judge any note head).

Episodes terminate when the simulator reports the chart finished. They are truncated
if the song clock runs ``TRUNCATE_AFTER_MS`` past the chart's last note end without
finishing (a safety net only).
"""

from __future__ import annotations

import os
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import gymnasium as gym
import numpy as np
from gymnasium import spaces

from beatpilot.chart import Chart, load_chart
from beatpilot.rules import RULES
from beatpilot.sim import Simulator

__all__ = [
    "BeatPilotEnv",
    "EpisodeStats",
    "register",
    "ENV_ID",
    "NUM_LANES",
    "FEATURES_PER_LANE",
    "FEATURE_DT1",
    "FEATURE_HOLD1",
    "FEATURE_DT2",
    "FEATURE_HOLD2",
    "FEATURE_HOLDING",
    "TIME_CLIP_MS",
    "GHOST_PENALTY",
    "MISS_PENALTY",
]

ENV_ID = "BeatPilot-v0"
NUM_LANES = 4
FEATURES_PER_LANE = 5
FEATURE_DT1 = 0
FEATURE_HOLD1 = 1
FEATURE_DT2 = 2
FEATURE_HOLD2 = 3
FEATURE_HOLDING = 4
TIME_CLIP_MS = 1000.0
GHOST_PENALTY = -0.05
MISS_PENALTY = -1.0
TRUNCATE_AFTER_MS = 5000
JUDGMENTS = ("PERFECT", "GREAT", "GOOD", "MISS")

ChartSource = str | os.PathLike | Chart
ChartSpec = ChartSource | Sequence[ChartSource]


def _get(obj: Any, *names: str, default: Any = None) -> Any:
    """Return the first attribute (or mapping key) of ``obj`` found among ``names``.

    Tolerates both snake_case and camelCase field names coming from other modules.
    """
    for name in names:
        if isinstance(obj, Mapping):
            if name in obj:
                return obj[name]
            continue
        if hasattr(obj, name):
            return getattr(obj, name)
        try:
            return obj[name]
        except (TypeError, KeyError, IndexError, AttributeError):
            pass
    return default


def _rule(*path: str, default: Any = None) -> Any:
    """Look up a nested value in ``RULES`` (dict or attribute object)."""
    cur: Any = RULES
    for key in path:
        cur = _get(cur, key)
        if cur is None:
            return default
    return cur


@dataclass
class EpisodeStats:
    """Per-episode counters the judge does not track itself."""

    ghost_presses: int = 0
    reward_sum: float = 0.0


class BeatPilotEnv(gym.Env):
    """BeatPilot as a Gymnasium environment.

    Args:
        chart: a chart file path, a :class:`~beatpilot.chart.Chart`, or a non-empty list of
            either; with a list, one chart is drawn uniformly at random each episode.
        obs_mode: ``"features"`` (20-dim float vector) or ``"pixels"`` (BGR frame).
        fps: simulator frame rate (frames per second of song time).
        frame_skip: number of simulator frames each :meth:`step` advances; the action is
            held for all of them and rewards are summed.
        seed: default seed for the episode RNG (chart choice); ``reset(seed=...)`` overrides.
        speed: scroll speed in px/ms (affects rendering only).
        render_mode: ``None`` or ``"rgb_array"`` (RGB frame from :mod:`beatpilot.render`).
        pixel_size: optional ``(height, width)`` to resize pixel observations to.
        input_latency_ms: passed to the simulator.
    """

    metadata = {"render_modes": ["rgb_array"], "render_fps": 60}

    def __init__(
        self,
        chart: ChartSpec,
        obs_mode: str = "features",
        fps: int = 60,
        frame_skip: int = 1,
        seed: int | None = None,
        speed: float | None = None,
        render_mode: str | None = None,
        pixel_size: tuple[int, int] | None = None,
        input_latency_ms: int = 0,
    ) -> None:
        super().__init__()
        if obs_mode not in ("features", "pixels"):
            raise ValueError(f"obs_mode must be 'features' or 'pixels', got {obs_mode!r}")
        if render_mode is not None and render_mode not in self.metadata["render_modes"]:
            raise ValueError(f"unsupported render_mode {render_mode!r}")
        if fps <= 0:
            raise ValueError("fps must be positive")
        if frame_skip < 1:
            raise ValueError("frame_skip must be >= 1")

        self.charts: list[Chart] = [self._as_chart(c) for c in self._as_list(chart)]
        if not self.charts:
            raise ValueError("at least one chart is required")
        self.obs_mode = obs_mode
        self.fps = int(fps)
        self.frame_skip = int(frame_skip)
        if speed is None:
            speed = _rule("playfield", "defaultSpeed", default=0.6)
        self.speed = float(speed)
        self.render_mode = render_mode
        self.pixel_size = pixel_size
        self.input_latency_ms = int(input_latency_ms)
        self.metadata = {**self.metadata, "render_fps": self.fps / self.frame_skip}
        self._default_seed = seed

        weights = _rule("weights", default={"PERFECT": 1.0, "GREAT": 0.7, "GOOD": 0.3, "MISS": 0.0})
        self._weights: dict[str, float] = {k: float(v) for k, v in dict(weights).items()}

        self.action_space = spaces.MultiBinary(NUM_LANES)
        if obs_mode == "features":
            self.observation_space = spaces.Box(
                low=-1.0, high=1.0, shape=(NUM_LANES * FEATURES_PER_LANE,), dtype=np.float32
            )
        else:
            h, w = (
                pixel_size
                if pixel_size is not None
                else (
                    int(_rule("playfield", "height", default=720)),
                    int(_rule("playfield", "width", default=480)),
                )
            )
            self.observation_space = spaces.Box(low=0, high=255, shape=(h, w, 3), dtype=np.uint8)

        self.chart: Chart = self.charts[0]
        self.sim: Simulator | None = None
        self.stats = EpisodeStats()
        self._now: float = 0.0
        self._pressed = np.zeros(NUM_LANES, dtype=bool)
        self._end_ms: float = 0.0
        self._seeded = False

    # ------------------------------------------------------------------ helpers
    @staticmethod
    def _as_list(chart: ChartSpec) -> list[ChartSource]:
        if isinstance(chart, (str, os.PathLike, Chart)):
            return [chart]
        return list(chart)

    @staticmethod
    def _as_chart(src: ChartSource) -> Chart:
        if isinstance(src, Chart):
            return src
        if isinstance(src, (str, os.PathLike)):
            return load_chart(Path(src))
        raise TypeError(f"expected chart path or Chart, got {type(src).__name__}")

    @staticmethod
    def _total_judgments(chart: Chart) -> int:
        return sum(2 if n.type == "hold" else 1 for n in chart.notes)

    @staticmethod
    def _chart_end_ms(chart: Chart) -> float:
        ends = [n.t + (n.dur or 0) for n in chart.notes]
        return float(max(ends, default=0))

    def _note_states(self) -> list[Any]:
        assert self.sim is not None
        return list(self.sim.visible_notes())

    # --------------------------------------------------------------- gym API
    def reset(
        self, *, seed: int | None = None, options: dict[str, Any] | None = None
    ) -> tuple[np.ndarray, dict[str, Any]]:
        """Start a new episode, choosing a chart (randomly if several were given).

        ``options={"chart_index": i}`` forces a specific chart from the list.
        """
        if seed is None and not self._seeded:
            seed = self._default_seed
        super().reset(seed=seed)
        self._seeded = True

        options = options or {}
        if "chart_index" in options:
            idx = int(options["chart_index"])
        elif len(self.charts) > 1:
            idx = int(self.np_random.integers(len(self.charts)))
        else:
            idx = 0
        self.chart = self.charts[idx]
        self.sim = Simulator(
            self.chart, speed=self.speed, fps=self.fps, input_latency_ms=self.input_latency_ms
        )
        self.sim.reset()
        # Process frame 0 with no keys so that the observation shows the judged state at
        # ``info["now"]`` and every step() advances exactly ``frame_skip`` frames.
        first = self.sim.step([False] * NUM_LANES)
        self.stats = EpisodeStats()
        self._now = float(_get(first, "now", default=0.0))
        self._pressed = np.zeros(NUM_LANES, dtype=bool)
        self._end_ms = self._chart_end_ms(self.chart)
        return self._observation(), self._info()

    def step(self, action: Any) -> tuple[np.ndarray, float, bool, bool, dict[str, Any]]:
        """Hold ``action`` for ``frame_skip`` simulator frames."""
        if self.sim is None:
            raise RuntimeError("call reset() before step()")
        act = np.asarray(action).astype(bool).reshape(-1)
        if act.shape != (NUM_LANES,):
            raise ValueError(f"action must have {NUM_LANES} elements, got shape {act.shape}")
        keys = [bool(a) for a in act]

        reward = 0.0
        terminated = False
        for _ in range(self.frame_skip):
            presses = act & ~self._pressed
            result = self.sim.step(keys)
            self._pressed = act.copy()
            self._now = float(_get(result, "now", default=self._now))
            reward += self._process_events(list(_get(result, "events", default=[]) or []), presses)
            if bool(_get(result, "done", default=False)):
                terminated = True
                break

        truncated = (not terminated) and self._now > self._end_ms + TRUNCATE_AFTER_MS
        return self._observation(), float(reward), terminated, bool(truncated), self._info()

    def _process_events(self, events: list[Any], presses: np.ndarray) -> float:
        """Convert judgment events + press edges of one frame into reward."""
        reward = 0.0
        head_hit_lanes: set[int] = set()
        for ev in events:
            judgment = str(_get(ev, "judgment"))
            part = _get(ev, "part", default="head")
            lane = int(_get(ev, "lane", default=-1))
            delta = _get(ev, "delta")
            if judgment == "MISS":
                reward += MISS_PENALTY
            else:
                reward += self._weights.get(judgment, 0.0)
            if part == "head" and delta is not None:
                head_hit_lanes.add(lane)
        for pressed_lane in np.flatnonzero(presses):
            if int(pressed_lane) not in head_hit_lanes:
                self.stats.ghost_presses += 1
                reward += GHOST_PENALTY
        self.stats.reward_sum += reward
        return reward

    # ----------------------------------------------------------- observation
    def _observation(self) -> np.ndarray:
        if self.obs_mode == "features":
            return self._features()
        return self._pixels()

    def _features(self) -> np.ndarray:
        obs = np.zeros((NUM_LANES, FEATURES_PER_LANE), dtype=np.float32)
        obs[:, FEATURE_DT1] = 1.0
        obs[:, FEATURE_DT2] = 1.0
        upcoming: list[list[Any]] = [[] for _ in range(NUM_LANES)]
        for ns in self._note_states():
            note = _get(ns, "note")
            lane = int(_get(note, "lane"))
            if not 0 <= lane < NUM_LANES:
                continue
            if _get(ns, "holding", default=False):
                obs[lane, FEATURE_HOLDING] = 1.0
            if _get(ns, "head") is None:
                upcoming[lane].append(note)
        for lane, notes in enumerate(upcoming):
            notes.sort(key=lambda n: _get(n, "t"))
            for k, note in enumerate(notes[:2]):
                dt = (float(_get(note, "t")) - self._now) / TIME_CLIP_MS
                obs[lane, FEATURE_DT1 + 2 * k] = np.clip(dt, -1.0, 1.0)
                obs[lane, FEATURE_HOLD1 + 2 * k] = 1.0 if _get(note, "type") == "hold" else 0.0
        return obs.reshape(-1)

    def _frame_bgr(self) -> np.ndarray:
        from beatpilot.render import render_frame  # lazy: only needed for pixels/render

        pressed = [bool(p) for p in self._pressed]
        return render_frame(self._note_states(), self._now, speed=self.speed, pressed=pressed)

    def _pixels(self) -> np.ndarray:
        frame = self._frame_bgr()
        shape = self.observation_space.shape
        assert shape is not None
        h, w = shape[:2]
        if frame.shape[:2] != (h, w):
            import cv2

            frame = cv2.resize(frame, (w, h), interpolation=cv2.INTER_AREA)
        return np.ascontiguousarray(frame, dtype=np.uint8)

    def render(self) -> np.ndarray | None:
        """Return the current playfield as an RGB ``(720, 480, 3)`` uint8 array."""
        if self.render_mode != "rgb_array":
            return None
        if self.sim is None:
            raise RuntimeError("call reset() before render()")
        return np.ascontiguousarray(self._frame_bgr()[..., ::-1])

    # ------------------------------------------------------------------ info
    def _info(self) -> dict[str, Any]:
        """Score snapshot from the simulator's judge (SPEC §4) plus env counters."""
        total = self._total_judgments(self.chart)
        sc: Any = self.sim.score if self.sim is not None else {}
        counts = {j: 0 for j in JUDGMENTS}
        counts.update({str(k): int(v) for k, v in dict(_get(sc, "counts", default={})).items()})
        return {
            "score": int(_get(sc, "score", default=0)),
            "accuracy": float(_get(sc, "accuracy", default=0.0)),
            "counts": counts,
            "combo": int(_get(sc, "combo", default=0)),
            "max_combo": int(_get(sc, "max_combo", "maxCombo", default=0)),
            "judged": int(_get(sc, "judged", default=sum(counts.values()))),
            "total": int(_get(sc, "total", default=total)),
            "ghost_presses": self.stats.ghost_presses,
            "episode_reward": self.stats.reward_sum,
            "now": self._now,
            "chart_id": _get(self.chart.meta, "id", default=None),
        }

    def close(self) -> None:
        """Release the simulator."""
        self.sim = None


def register(env_id: str = ENV_ID) -> None:
    """Register :class:`BeatPilotEnv` with Gymnasium (idempotent).

    Usage: ``register(); gym.make("BeatPilot-v0", chart="charts/x.json")``.
    """
    if env_id in gym.registry:
        return
    gym.register(id=env_id, entry_point="beatpilot.env:BeatPilotEnv")
