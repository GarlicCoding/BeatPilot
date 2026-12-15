"""Tests for beatpilot.env (BeatPilotEnv, module P3)."""

from __future__ import annotations

import json
from pathlib import Path

import gymnasium as gym
import numpy as np
import pytest
from gymnasium.utils.env_checker import check_env

from beatpilot.chart import Chart, Note
from beatpilot.env import (
    ENV_ID,
    FEATURE_DT1,
    FEATURE_DT2,
    FEATURE_HOLD1,
    FEATURE_HOLDING,
    FEATURES_PER_LANE,
    GHOST_PENALTY,
    BeatPilotEnv,
    register,
)


def make_chart(notes: list[Note], cid: str = "test", length_ms: int | None = None) -> Chart:
    """Build a small in-memory chart."""
    end = max((n.t + n.dur for n in notes), default=0)
    meta = {
        "id": cid,
        "title": cid.title(),
        "artist": "BeatPilot Test",
        "bpm": 120,
        "offsetMs": 0,
        "level": 1,
        "lengthMs": length_ms if length_ms is not None else end + 1000,
        "audio": {"type": "synth", "seed": 1, "style": "electro"},
    }
    return Chart(meta=meta, notes=notes)


@pytest.fixture
def simple_chart() -> Chart:
    return make_chart(
        [
            Note(t=500, lane=0, type="tap"),
            Note(t=700, lane=2, type="hold", dur=400),
            Note(t=900, lane=1, type="tap"),
            Note(t=1000, lane=0, type="tap"),
            Note(t=1300, lane=3, type="tap"),
            Note(t=1300, lane=0, type="tap"),
            Note(t=1600, lane=2, type="tap"),
        ]
    )


def oracle_policy(obs: np.ndarray, prev: np.ndarray) -> np.ndarray:
    """Feature-based near-perfect player: press when a head is within ~1 frame, keep holds."""
    o = obs.reshape(4, FEATURES_PER_LANE)
    act = np.zeros(4, dtype=np.int8)
    for lane in range(4):
        due = -0.1 <= o[lane, FEATURE_DT1] <= 0.017
        if o[lane, FEATURE_HOLDING] > 0.5:
            act[lane] = 1
        elif due and not prev[lane]:
            act[lane] = 1
    return act


def run_episode(env: BeatPilotEnv, policy=None, max_steps: int = 100_000):
    obs, info = env.reset(seed=0)
    total_reward = 0.0
    prev = np.zeros(4, dtype=np.int8)
    for _ in range(max_steps):
        act = policy(obs, prev) if policy else np.zeros(4, dtype=np.int8)
        obs, reward, terminated, truncated, info = env.step(act)
        prev = act
        total_reward += reward
        assert env.observation_space.contains(obs)
        if terminated or truncated:
            return total_reward, info, terminated
    raise AssertionError("episode did not end")


def test_spaces(simple_chart: Chart) -> None:
    env = BeatPilotEnv(simple_chart)
    assert env.action_space == gym.spaces.MultiBinary(4)
    assert env.observation_space.shape == (20,)
    assert env.observation_space.dtype == np.float32
    obs, info = env.reset(seed=1)
    assert env.observation_space.contains(obs)
    for key in ("score", "accuracy", "counts", "combo", "max_combo", "judged", "total"):
        assert key in info
    assert info["total"] == 8  # 6 taps + 2 * 1 hold
    assert set(info["counts"]) == {"PERFECT", "GREAT", "GOOD", "MISS"}


def test_check_env_features(simple_chart: Chart) -> None:
    check_env(BeatPilotEnv(simple_chart), skip_render_check=True)


def test_check_env_pixels(simple_chart: Chart) -> None:
    pytest.importorskip("beatpilot.render")
    env = BeatPilotEnv(simple_chart, obs_mode="pixels", pixel_size=(180, 120))
    assert env.observation_space.shape == (180, 120, 3)
    check_env(env, skip_render_check=True)


def test_feature_layout(simple_chart: Chart) -> None:
    env = BeatPilotEnv(simple_chart)
    obs, info = env.reset(seed=0)
    o = obs.reshape(4, FEATURES_PER_LANE)
    now = info["now"]
    # lane 0: taps at 500 then 1000
    assert o[0, FEATURE_DT1] == pytest.approx(np.clip((500 - now) / 1000, -1, 1), abs=1e-5)
    assert o[0, FEATURE_HOLD1] == 0.0
    expected2 = np.clip((1000 - now) / 1000, -1, 1)
    assert o[0, FEATURE_DT2] == pytest.approx(expected2, abs=1e-5)
    # lane 2: hold at 700
    assert o[2, FEATURE_HOLD1] == 1.0
    assert o[2, FEATURE_HOLDING] == 0.0
    assert np.all(o[:, FEATURE_HOLDING] == 0.0)


def test_idle_misses_everything(simple_chart: Chart) -> None:
    env = BeatPilotEnv(simple_chart)
    reward, info, terminated = run_episode(env)
    assert terminated
    assert info["counts"]["MISS"] == info["total"] == 8
    assert info["score"] == 0
    assert reward == pytest.approx(-8.0)
    assert info["combo"] == 0


def test_oracle_policy_full_combo(simple_chart: Chart) -> None:
    env = BeatPilotEnv(simple_chart)
    reward, info, terminated = run_episode(env, oracle_policy)
    assert terminated
    assert info["counts"]["MISS"] == 0
    assert info["judged"] == info["total"]
    assert info["accuracy"] > 95.0
    assert info["max_combo"] == info["total"]
    assert info["ghost_presses"] == 0
    assert reward > 0.95 * info["total"]


def test_ghost_press_penalty() -> None:
    chart = make_chart([Note(t=3000, lane=1, type="tap")])
    env = BeatPilotEnv(chart)
    env.reset(seed=0)
    _, reward, *_rest, info = env.step(np.array([1, 0, 0, 0], dtype=np.int8))
    assert reward == pytest.approx(GHOST_PENALTY)
    assert info["ghost_presses"] == 1
    # holding the key down is not a new press
    _, reward, *_ = env.step(np.array([1, 0, 0, 0], dtype=np.int8))
    assert reward == pytest.approx(0.0)


def test_frame_skip_advances_time(simple_chart: Chart) -> None:
    env1 = BeatPilotEnv(simple_chart, frame_skip=1)
    env4 = BeatPilotEnv(simple_chart, frame_skip=4)
    _, i1 = env1.reset(seed=0)
    _, i4 = env4.reset(seed=0)
    *_, a = env1.step(np.zeros(4, dtype=np.int8))
    *_, b = env4.step(np.zeros(4, dtype=np.int8))
    d1 = a["now"] - i1["now"]
    d4 = b["now"] - i4["now"]
    assert d1 > 0
    assert d4 == pytest.approx(4 * d1, abs=1.0)


def test_random_chart_per_episode_is_seeded() -> None:
    charts = [
        make_chart([Note(t=400 + 100 * i, lane=i % 4, type="tap")], cid=f"c{i}") for i in range(5)
    ]
    env_a = BeatPilotEnv(charts, seed=123)
    env_b = BeatPilotEnv(charts, seed=123)
    ids_a = [env_a.reset()[1]["chart_id"] for _ in range(12)]
    ids_b = [env_b.reset()[1]["chart_id"] for _ in range(12)]
    assert ids_a == ids_b
    assert len(set(ids_a)) > 1
    _, info = env_a.reset(options={"chart_index": 3})
    assert info["chart_id"] == "c3"


def test_chart_from_path(tmp_path: Path) -> None:
    data = {
        "version": 1,
        "meta": {
            "id": "file-chart",
            "title": "File Chart",
            "artist": "T",
            "bpm": 120,
            "offsetMs": 0,
            "level": 1,
            "lengthMs": 2000,
            "audio": {"type": "synth", "seed": 1, "style": "electro"},
        },
        "notes": [{"t": 500, "lane": 1, "type": "tap"}],
    }
    path = tmp_path / "c.json"
    path.write_text(json.dumps(data))
    env = BeatPilotEnv(str(path))
    _, info = env.reset(seed=0)
    assert info["chart_id"] == "file-chart"
    assert info["total"] == 1


def test_render_rgb_array(simple_chart: Chart) -> None:
    pytest.importorskip("beatpilot.render")
    env = BeatPilotEnv(simple_chart, render_mode="rgb_array")
    env.reset(seed=0)
    frame = env.render()
    assert frame is not None
    assert frame.shape == (720, 480, 3) and frame.dtype == np.uint8
    assert BeatPilotEnv(simple_chart).render() is None


def test_invalid_arguments(simple_chart: Chart) -> None:
    with pytest.raises(ValueError):
        BeatPilotEnv(simple_chart, obs_mode="bogus")
    with pytest.raises(ValueError):
        BeatPilotEnv(simple_chart, frame_skip=0)
    with pytest.raises(ValueError):
        BeatPilotEnv([])
    env = BeatPilotEnv(simple_chart)
    with pytest.raises(RuntimeError):
        env.step(np.zeros(4, dtype=np.int8))


def test_register_and_make(simple_chart: Chart) -> None:
    register()
    register()  # idempotent
    env = gym.make(ENV_ID, chart=simple_chart)
    obs, _ = env.reset(seed=0)
    assert obs.shape == (20,)
    env.close()
