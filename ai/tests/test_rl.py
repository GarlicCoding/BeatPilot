"""Tests for the tabular Q-learning agent (P6): beatpilot.agents.rl and beatpilot.train_rl."""

from __future__ import annotations

import csv
import json
from pathlib import Path

import numpy as np
import pytest

from beatpilot.agents.rl import (
    DT_EDGES_MS,
    N_DT,
    N_STATES,
    QConfig,
    RLAgent,
    canonical_is_hold,
    decode_state,
    dt_bucket,
    encode_state,
    obs_to_lane_features,
)
from beatpilot.chart import chart_to_dict, validate_chart
from beatpilot.sim import Simulator
from beatpilot.train_rl import (
    QConfig as TrainQConfig,
)
from beatpilot.train_rl import (
    evaluate,
    generate_training_chart,
    lane_features,
    main,
    run_episode,
    train,
)


# ----------------------------------------------------------------------------- state encoding
def test_dt_buckets_are_finer_near_zero() -> None:
    widths = np.diff(DT_EDGES_MS)
    near = widths[np.abs(DT_EDGES_MS[:-1]) < 50]
    far = widths[DT_EDGES_MS[:-1] > 200]
    assert near.max() <= 15 < 100 <= far.min()
    assert dt_bucket(-5000) == 0
    assert dt_bucket(5000) == N_DT - 1
    vals = np.linspace(-200, 1200, 500)
    assert np.all(np.diff(dt_bucket(vals)) >= 0)


def test_encode_decode_roundtrip_covers_all_states() -> None:
    seen = set()
    for b in range(N_DT):
        dt = -1000.0 if b == 0 else float(DT_EDGES_MS[b - 1])
        for h in (0, 1):
            for a in (0, 1):
                for k in (0, 1):
                    s = int(encode_state(dt, h, a, k))
                    assert decode_state(s) == (b, h, a, k)
                    seen.add(s)
    assert seen == set(range(N_STATES))


def test_qconfig_schedules_decay() -> None:
    cfg = QConfig()
    assert cfg.epsilon(0.0) == pytest.approx(cfg.eps_start)
    assert cfg.epsilon(1.0) == pytest.approx(cfg.eps_end)
    assert cfg.lr(0.0) == pytest.approx(cfg.lr_start)
    assert cfg.lr(1.0) == pytest.approx(cfg.lr_end)
    assert cfg.lr(0.5) < cfg.lr(0.1)
    assert TrainQConfig is QConfig


# ----------------------------------------------------------------------------- agent
def test_untrained_agent_is_idle_and_tracks_keys() -> None:
    agent = RLAgent()
    obs = np.zeros(20, dtype=np.float32)
    act = agent.act(obs)
    assert act.shape == (4,) and act.dtype == np.int8
    assert not act.any()
    q = np.zeros((N_STATES, 2))
    q[:, 1] = 1.0  # always press
    agent = RLAgent(q)
    assert agent.act(obs).all()
    assert agent.keys.all()
    agent.reset()
    assert not agent.keys.any()


def test_agent_rejects_bad_table_shape() -> None:
    with pytest.raises(ValueError):
        RLAgent(np.zeros((3, 2)))


def test_save_load_roundtrip(tmp_path: Path) -> None:
    q = np.random.default_rng(0).normal(size=(N_STATES, 2))
    path = RLAgent(q).save(tmp_path / "m" / "q.npy")
    np.testing.assert_array_equal(RLAgent.load(path).q, q)


def test_obs_to_lane_features_layout() -> None:
    obs = np.zeros(20)
    obs[5 * 2 + 0] = 0.25
    obs[5 * 2 + 1] = 1.0
    obs[5 * 3 + 4] = 1.0
    dt, hold, holding = obs_to_lane_features(obs)
    assert dt[2] == pytest.approx(250.0)
    assert hold.tolist() == [False, False, True, False]
    assert holding.tolist() == [False, False, False, True]


# ----------------------------------------------------------------------------- training pieces
def test_generated_training_chart_is_valid() -> None:
    for seed in range(5):
        chart = generate_training_chart(seed, 8000)
        assert chart.notes
        validate_chart(chart_to_dict(chart))


@pytest.mark.parametrize("seed", [1, 3, 5, 8])
def test_lane_features_match_env_observation(seed: int) -> None:
    """Simulator-side training features map to the same Q state as env observations.

    Holds 1000-1200 ms away are visible to the env (``dt`` clipped to 1.0) but carry no timing
    information; both paths canonicalise their hold flag to 0 (env docstring encoding).
    """
    env_mod = pytest.importorskip("beatpilot.env")
    chart = generate_training_chart(seed, 6000)
    assert any(n.type == "hold" for n in chart.notes)
    env = env_mod.BeatPilotEnv(chart)
    obs, _ = env.reset()
    sim = Simulator(chart)
    sim.step([False] * 4)  # env.reset() processes frame 0
    rng = np.random.default_rng(seed)
    saw_hold = saw_holding = False
    for _ in range(400):
        dt, hold, holding = lane_features(sim)
        e_dt, e_hold, e_holding = obs_to_lane_features(obs)
        np.testing.assert_allclose(dt, e_dt, atol=1e-3)
        assert hold.tolist() == e_hold.tolist()
        assert holding.tolist() == e_holding.tolist()
        np.testing.assert_array_equal(
            encode_state(dt, hold, holding, False), encode_state(e_dt, e_hold, e_holding, False)
        )
        saw_hold |= bool(hold.any())
        saw_holding |= bool(holding.any())
        # Bias towards holding keys down so active holds actually occur.
        action = (rng.random(4) < 0.7).astype(np.int64)
        obs, *_ = env.step(action)
        sim.step([bool(a) for a in action])
    assert saw_hold and saw_holding


def test_far_hold_flag_is_canonicalised() -> None:
    obs = np.zeros(20)
    obs[0], obs[1] = 1.0, 1.0  # hold at the 1000 ms clip boundary (env: visible, not timed)
    obs[5], obs[6] = 0.5, 1.0  # hold 500 ms away
    _, hold, _ = obs_to_lane_features(obs)
    assert hold.tolist() == [False, True, False, False]
    flags = canonical_is_hold(np.array([999.0, 1000.0]), np.array([True, True]))
    assert flags.tolist() == [True, False]


def test_training_is_deterministic() -> None:
    kw = dict(
        episodes=8,
        seed=3,
        eval_every=4,
        dense_until=0,
        chart_length_ms=4000,
        eval_charts=[generate_training_chart(7, 4000)],
        heldout=[generate_training_chart(8, 4000)],
        verbose=False,
    )
    a, b = train(**kw), train(**kw)  # type: ignore[arg-type]
    np.testing.assert_array_equal(a.q_table, b.q_table)
    assert a.heldout_accuracy == b.heldout_accuracy
    assert [r["eval_accuracy"] for r in a.curve] == [r["eval_accuracy"] for r in b.curve]


def test_zero_table_scores_zero_and_learning_improves() -> None:
    """An untrained table scores 0 %; a short (~3 s, deterministic) run generalises to new charts.

    60 episodes left the result seed-sensitive (held-out 75-96 %); at 150 episodes every seed tried
    (0-5) reaches >= 90 % on three held-out charts, so the thresholds below have a safe margin.
    """
    q = np.zeros((N_STATES, 2))
    chart = generate_training_chart(42, 6000)
    assert run_episode(chart, q).accuracy == 0.0
    heldout = [generate_training_chart(s, 8000) for s in (8, 10, 12)]
    result = train(
        episodes=150,
        seed=1,
        eval_every=50,
        dense_until=0,
        chart_length_ms=6000,
        config=QConfig(eps_decay_frac=0.5),
        eval_charts=[generate_training_chart(7, 6000)],
        heldout=heldout,
        verbose=False,
    )
    assert result.curve[0]["eval_accuracy"] == 0.0
    assert result.curve[-1]["eval_accuracy"] > 85.0
    assert result.heldout_accuracy > 85.0
    assert result.heldout_names == ["rl-train-8", "rl-train-10", "rl-train-12"]
    assert evaluate(result.q_table, [generate_training_chart(9, 6000)]) > 85.0


def test_cli_writes_artifacts(tmp_path: Path) -> None:
    out = tmp_path / "q_table.npy"
    res_dir = tmp_path / "results"
    main(
        [
            "--episodes",
            "3",
            "--eval-every",
            "1",
            "--out",
            str(out),
            "--results",
            str(res_dir),
            "--quiet",
        ]
    )
    assert np.load(out).shape == (N_STATES, 2)
    rows = list(csv.DictReader((res_dir / "rl_learning_curve.csv").open()))
    assert [int(r["episode"]) for r in rows] == [0, 1, 2, 3]
    assert (res_dir / "rl_learning_curve.png").stat().st_size > 0
    summary = json.loads((res_dir / "rl_summary.json").read_text())
    assert "heldout_accuracy" in summary


def test_shipped_model_plays_well_if_present() -> None:
    from beatpilot.agents.rl import DEFAULT_Q_PATH

    if not DEFAULT_Q_PATH.exists():
        pytest.skip("no trained model yet")
    q = RLAgent.load().q
    assert evaluate(q, [generate_training_chart(123_456, 10000)]) > 90.0
