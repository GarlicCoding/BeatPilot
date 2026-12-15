"""Golden cross-implementation tests (module X2).

* ``spec/golden/handcrafted.json``: adversarial cases whose expected results were derived by hand
  from docs/SPEC.md (§3, §3.1, §4) — checked against the Python engine.
* ``spec/golden/fuzz.json``: random charts/replays with recorded Python-engine results. Re-running
  them here is a regression guard; ``game/src/golden.test.ts`` checks the TS engine against the same
  recorded results, which is what makes the two engines provably identical on these inputs.

Regenerate with ``python scripts/golden_gen.py`` (only after a deliberate SPEC change).
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from beatpilot.chart import chart_from_dict
from beatpilot.judge import JudgeEngine

ROOT = Path(__file__).resolve().parents[2]
GOLDEN = ROOT / "spec" / "golden"
HAND = json.loads((GOLDEN / "handcrafted.json").read_text(encoding="utf-8"))["cases"]
FUZZ = json.loads((GOLDEN / "fuzz.json").read_text(encoding="utf-8"))["cases"]


def run(case: dict[str, Any]) -> dict[str, Any]:
    """Shared protocol: update(ev.t); input(ev) for each event, then update(endTime)."""
    eng = JudgeEngine(chart_from_dict(case["chart"]))
    stream = []
    for ev in case["events"]:
        stream += eng.update(ev["t"])
        stream += eng.input(ev["t"], ev["lane"], ev["down"])
    stream += eng.update(case["endTime"])
    s = eng.score
    return {
        "notes": [{"head": ns.head, "tail": ns.tail} for ns in eng.notes],
        "counts": dict(s.counts),
        "total": s.total,
        "judged": s.judged,
        "score": s.score,
        "accuracy": s.accuracy,
        "maxCombo": s.max_combo,
        "combo": s.combo,
        "rank": eng.rank(),
        "fullCombo": eng.full_combo(),
        "finished": eng.finished(),
        "events": [[e.time, e.note_index, e.part, e.judgment] for e in stream],
    }


def _diff(expected: dict[str, Any], actual: dict[str, Any]) -> list[str]:
    out = []
    for i, (e, a) in enumerate(zip(expected["notes"], actual["notes"], strict=False)):
        if e != a:
            out.append(f"note[{i}] expected {e} got {a}")
    for k in ("counts", "total", "judged", "score", "maxCombo", "combo", "rank", "fullCombo"):
        if expected[k] != actual[k]:
            out.append(f"{k}: expected {expected[k]!r} got {actual[k]!r}")
    if abs(expected["accuracy"] - actual["accuracy"]) > 1e-9:
        out.append(f"accuracy: expected {expected['accuracy']} got {actual['accuracy']}")
    return out


@pytest.mark.parametrize("case", HAND, ids=[c["name"] for c in HAND])
def test_handcrafted(case: dict[str, Any]) -> None:
    actual = run(case)
    assert actual["finished"], "engine must have judged every head and tail by endTime"
    problems = _diff(case["expected"], actual)
    assert not problems, f"{case['name']}: {case['description']}\n  " + "\n  ".join(problems)


@pytest.mark.parametrize("case", FUZZ, ids=[c["name"] for c in FUZZ])
def test_fuzz_regression(case: dict[str, Any]) -> None:
    actual = run(case)
    rec = case["python"]
    assert not _diff(rec, actual), _diff(rec, actual)
    assert actual["events"] == rec["events"]


def test_fuzz_invariants() -> None:
    """Engine-independent sanity checks on the recorded fuzz results."""
    for case in FUZZ:
        r = case["python"]
        total = sum(2 if n["type"] == "hold" else 1 for n in case["chart"]["notes"])
        assert r["total"] == r["judged"] == total == sum(r["counts"].values()) == len(r["events"])
        assert 0 <= r["combo"] <= r["maxCombo"] <= total - r["counts"]["MISS"]
        assert 0 <= r["score"] <= 1_000_000
