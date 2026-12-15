"""Shared chart-validation fixtures in spec/chart_cases/ (also run by chartCases.test.ts).

Each case file is ``{"description", "input", "expect"}`` where ``expect`` is either
``{"valid": true, "notes"?: [...]}`` (``notes`` = normalized notes) or
``{"valid": false, "path": "<error path>", "match"?: "<message substring>"}``.
Non-finite numbers, which strict JSON cannot express, are written as ``{"$float": "NaN"}``,
``{"$float": "Infinity"}`` or ``{"$float": "-Infinity"}``.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import pytest

from beatpilot.chart import ChartError, load_chart, validate_chart
from beatpilot.rules import repo_root

CASES_DIR = repo_root() / "spec" / "chart_cases"
CASE_FILES = sorted(CASES_DIR.glob("*/*.json"))
_FLOATS = {"NaN": math.nan, "Infinity": math.inf, "-Infinity": -math.inf}


def _decode(v: Any) -> Any:
    """Replace ``{"$float": ...}`` markers by the corresponding non-finite float."""
    if isinstance(v, dict):
        if set(v) == {"$float"}:
            return _FLOATS[v["$float"]]
        return {k: _decode(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_decode(x) for x in v]
    return v


def _load(p: Path) -> dict[str, Any]:
    case = json.loads(p.read_text(encoding="utf-8"))
    assert set(case) == {"description", "input", "expect"}, p
    assert case["expect"]["valid"] is (p.parent.name == "valid"), f"{p}: folder vs expect.valid"
    return case


def test_case_inventory() -> None:
    assert len(CASE_FILES) >= 30
    assert {p.parent.name for p in CASE_FILES} == {"valid", "invalid"}


@pytest.mark.parametrize("path", CASE_FILES, ids=lambda p: f"{p.parent.name}/{p.stem}")
def test_chart_case(path: Path) -> None:
    case = _load(path)
    expect = case["expect"]
    data = _decode(case["input"])
    if expect["valid"]:
        chart = validate_chart(data)
        if "notes" in expect:
            assert [n.to_dict() for n in chart.notes] == expect["notes"]
        return
    with pytest.raises(ChartError) as ei:
        validate_chart(data)
    assert ei.value.path == expect["path"], str(ei.value)
    assert str(ei.value).startswith(f"{expect['path']}: ")
    if "match" in expect:
        assert expect["match"] in str(ei.value)


def test_nan_literal_in_file_rejected(tmp_path: Path) -> None:
    """Python's json module parses bare NaN/Infinity literals; validation must still reject them."""
    base = _load(CASES_DIR / "valid" / "base.json")["input"]
    text = json.dumps(base).replace('"bpm": 120', '"bpm": NaN')
    p = tmp_path / "nan.json"
    p.write_text(text, encoding="utf-8")
    with pytest.raises(ChartError) as ei:
        load_chart(p)
    assert ei.value.path == "meta.bpm"
