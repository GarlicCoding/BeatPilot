"""Tabular Q-learning agent for BeatPilot (module P6).

Design
------
The 4-lane game is decomposed into four independent *per-lane* decision problems that share a
single Q-table (a lane is a lane: the optimal timing policy does not depend on which key it is).

Per-lane state (all derived from the ``features`` observation of :class:`beatpilot.env.BeatPilotEnv`
plus the agent's own previous action):

* ``dt`` bucket -- time-to-hit of the next unjudged note head, discretised with *non-uniform*
  bucket edges (:data:`DT_EDGES_MS`) that are fine near 0 ms (where the judgment windows are) and
  coarse far away;
* ``is_hold`` -- whether that next note is a hold;
* ``holding`` -- whether a hold is currently active in the lane;
* ``key`` -- whether the agent's key is currently down (its previous action).

Actions are ``0 = key up`` and ``1 = key down`` (the desired key state for the next frame, exactly
like the simulator / env action). Rewards are attributed per lane from that lane's judgment events
(weight on hit, ``-1`` on MISS, ``-0.05`` on a ghost press), which gives much cleaner credit
assignment than the summed env reward.

The Q-table has shape ``(N_STATES, 2)`` and is stored as ``ai/models/q_table.npy``.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

import numpy as np

__all__ = [
    "DT_EDGES_MS",
    "N_DT",
    "N_STATES",
    "N_ACTIONS",
    "NUM_LANES",
    "FEATURES_PER_LANE",
    "DEFAULT_Q_PATH",
    "dt_bucket",
    "encode_state",
    "decode_state",
    "obs_to_lane_features",
    "canonical_is_hold",
    "greedy_actions",
    "QConfig",
    "RLAgent",
]

NUM_LANES: int = 4
#: Layout of the env ``features`` observation (see :mod:`beatpilot.env`): 5 floats per lane.
FEATURES_PER_LANE: int = 5
_F_DT1, _F_HOLD1, _F_HOLDING = 0, 1, 4
#: Env time features are ``ms / TIME_CLIP_MS`` clipped to [-1, 1].
TIME_CLIP_MS: float = 1000.0
#: Tolerance for float32 rounding of clipped env time features (frame times: multiples of 1/3 ms).
_CLIP_EPS_MS: float = 0.1

#: Bucket edges (ms) for the time-to-next-head feature. Bucket ``i`` covers
#: ``[edges[i-1], edges[i])``; bucket 0 is ``< edges[0]`` and the last bucket ``>= edges[-1]``
#: (which also encodes "no note within 1 s"). Finer near 0 where PERFECT (35 ms) / GREAT (70 ms) /
#: GOOD (110 ms) windows live; one 60 fps frame is ~16.7 ms.
DT_EDGES_MS: np.ndarray = np.array(
    [
        -110,
        -80,
        -60,
        -45,
        -35,
        -25,
        -17,
        -9,
        0,
        9,
        17,
        25,
        35,
        45,
        60,
        80,
        110,
        150,
        220,
        350,
        600,
        999,
    ],
    dtype=np.float64,
)
N_DT: int = len(DT_EDGES_MS) + 1
N_ACTIONS: int = 2
#: dt bucket x is_hold x holding x key.
N_STATES: int = N_DT * 2 * 2 * 2

DEFAULT_Q_PATH: Path = Path(__file__).resolve().parents[2] / "models" / "q_table.npy"


def dt_bucket(dt_ms: np.ndarray | float) -> np.ndarray:
    """Map time-to-hit values (ms, positive = approaching) to bucket indices ``0..N_DT-1``."""
    return np.searchsorted(DT_EDGES_MS, np.asarray(dt_ms, dtype=np.float64), side="right")


def encode_state(
    dt_ms: np.ndarray | float,
    is_hold: np.ndarray | bool,
    holding: np.ndarray | bool,
    key: np.ndarray | bool,
) -> np.ndarray:
    """Encode per-lane features into integer state indices (vectorised over lanes)."""
    b = dt_bucket(dt_ms)
    h = np.asarray(is_hold, dtype=np.int64)
    a = np.asarray(holding, dtype=np.int64)
    k = np.asarray(key, dtype=np.int64)
    return ((b * 2 + h) * 2 + a) * 2 + k


def decode_state(state: int) -> tuple[int, int, int, int]:
    """Inverse of :func:`encode_state`: return ``(dt_bucket, is_hold, holding, key)``."""
    s = int(state)
    k = s % 2
    s //= 2
    a = s % 2
    s //= 2
    h = s % 2
    return s // 2, h, a, k


def canonical_is_hold(dt_ms: np.ndarray | float, is_hold: np.ndarray | bool) -> np.ndarray:
    """Apply the env docstring's "missing note" rule to the hold flag.

    :mod:`beatpilot.env` documents that a next note further than ``TIME_CLIP_MS`` away is encoded
    as time ``1.0`` *and* ``is_hold = 0``. The env's implementation, however, builds its features
    from :meth:`Simulator.visible_notes`, whose horizon (``720 / speed`` ~ 1200 ms) is longer than
    the 1000 ms clip, so a hold 1000-1200 ms away shows up as ``dt = 1.0, is_hold = 1``. A note at
    the clip boundary carries no usable timing information, so the agent canonicalises the flag to
    the documented encoding: ``is_hold`` is only kept when ``dt_ms`` is strictly inside the clip
    range. Observations from the env and features computed directly from the simulator (training)
    therefore map to the same Q state either way.
    """
    dt = np.asarray(dt_ms, dtype=np.float64)
    return np.asarray(is_hold, dtype=bool) & (dt < TIME_CLIP_MS - _CLIP_EPS_MS)


def obs_to_lane_features(
    obs: Sequence[float] | np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Split an env ``features`` observation (20 floats) into per-lane ``(dt_ms, is_hold, holding)``
    arrays.

    ``dt_ms`` is rounded to 1 µs to undo float32 rounding of the env observation (otherwise e.g. a
    note exactly 999 ms away arrives as 998.99997 ms and lands in the wrong bucket); the hold flag
    is canonicalised with :func:`canonical_is_hold`.
    """
    o = np.asarray(obs, dtype=np.float64).reshape(NUM_LANES, FEATURES_PER_LANE)
    dt_ms = np.round(o[:, _F_DT1] * TIME_CLIP_MS, 3)
    return dt_ms, canonical_is_hold(dt_ms, o[:, _F_HOLD1] > 0.5), o[:, _F_HOLDING] > 0.5


def greedy_actions(q: np.ndarray, states: np.ndarray) -> np.ndarray:
    """Greedy actions for ``states``; ties resolve to ``0`` (key up): an all-zero table is idle."""
    vals = q[states]
    out: np.ndarray = (vals[..., 1] > vals[..., 0]).astype(np.int64)
    return out


@dataclass
class QConfig:
    """Hyper-parameters of the tabular Q-learning update.

    Attributes:
        gamma: Per-frame discount factor.
        eps_start / eps_end: Epsilon-greedy exploration, decayed linearly over ``eps_decay_frac``
            of training, then held at ``eps_end``.
        lr_start / lr_end: Learning rate, decayed geometrically over the whole run.
    """

    gamma: float = 0.95
    eps_start: float = 1.0
    eps_end: float = 0.02
    eps_decay_frac: float = 0.6
    lr_start: float = 0.5
    lr_end: float = 0.05

    def epsilon(self, progress: float) -> float:
        """Exploration rate at training progress ``progress`` in [0, 1]."""
        f = min(1.0, max(0.0, progress / max(self.eps_decay_frac, 1e-9)))
        return self.eps_start + (self.eps_end - self.eps_start) * f

    def lr(self, progress: float) -> float:
        """Learning rate at training progress ``progress`` in [0, 1] (geometric decay)."""
        p = min(1.0, max(0.0, progress))
        return float(self.lr_start * (self.lr_end / self.lr_start) ** p)


class RLAgent:
    """Greedy (or epsilon-greedy) player driven by a shared per-lane Q-table.

    The agent is stateful only in that it remembers its own previous key state per lane (part of
    the Q state); call :meth:`reset` at the start of every episode.

    Args:
        q_table: Array of shape ``(N_STATES, 2)``. Defaults to zeros (an untrained, idle agent).
        epsilon: Exploration rate used by :meth:`act` (0 = greedy).
        seed: RNG seed for exploration.

    Example:
        >>> agent = RLAgent.load()                       # doctest: +SKIP
        >>> obs, _ = env.reset(); agent.reset()          # doctest: +SKIP
        >>> obs, r, term, trunc, info = env.step(agent.act(obs))  # doctest: +SKIP
    """

    def __init__(
        self, q_table: np.ndarray | None = None, epsilon: float = 0.0, seed: int | None = None
    ) -> None:
        if q_table is None:
            q_table = np.zeros((N_STATES, N_ACTIONS), dtype=np.float64)
        q_table = np.asarray(q_table, dtype=np.float64)
        if q_table.shape != (N_STATES, N_ACTIONS):
            raise ValueError(
                f"q_table must have shape {(N_STATES, N_ACTIONS)}, got {q_table.shape}"
            )
        self.q: np.ndarray = q_table
        self.epsilon: float = float(epsilon)
        self.rng = np.random.default_rng(seed)
        self.keys: np.ndarray = np.zeros(NUM_LANES, dtype=bool)

    # ------------------------------------------------------------------ persistence
    @classmethod
    def load(cls, path: str | Path = DEFAULT_Q_PATH, **kwargs: object) -> RLAgent:
        """Create an agent from a saved ``q_table.npy``."""
        return cls(np.load(Path(path)), **kwargs)  # type: ignore[arg-type]

    def save(self, path: str | Path = DEFAULT_Q_PATH) -> Path:
        """Save the Q-table as ``.npy`` (parent directories are created)."""
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        np.save(p, self.q)
        return p

    # ------------------------------------------------------------------ acting
    def reset(self) -> None:
        """Forget the remembered key state (all keys up). Call at every episode start."""
        self.keys = np.zeros(NUM_LANES, dtype=bool)

    def states(self, dt_ms: np.ndarray, is_hold: np.ndarray, holding: np.ndarray) -> np.ndarray:
        """Per-lane state indices for the given features and the agent's current key state."""
        return encode_state(dt_ms, is_hold, holding, self.keys)

    def act_lanes(self, dt_ms: np.ndarray, is_hold: np.ndarray, holding: np.ndarray) -> np.ndarray:
        """Choose key states from per-lane features (ms). Returns a bool array of length 4."""
        s = self.states(dt_ms, is_hold, holding)
        a = greedy_actions(self.q, s)
        if self.epsilon > 0.0:
            explore = self.rng.random(a.shape[0]) < self.epsilon
            a = np.where(explore, self.rng.integers(0, 2, a.shape[0]), a)
        self.keys = a.astype(bool)
        return self.keys.copy()

    def act(self, obs: Sequence[float] | np.ndarray) -> np.ndarray:
        """Choose the ``MultiBinary(4)`` action for an env ``features`` observation."""
        dt_ms, is_hold, holding = obs_to_lane_features(obs)
        return self.act_lanes(dt_ms, is_hold, holding).astype(np.int8)

    __call__ = act

    def policy_table(self) -> np.ndarray:
        """Greedy action per ``(dt_bucket, is_hold, holding, key)`` as a 4-D int array."""
        return greedy_actions(self.q, np.arange(N_STATES)).reshape(N_DT, 2, 2, 2)
