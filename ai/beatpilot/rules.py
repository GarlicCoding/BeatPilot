"""Game rules shared by every BeatPilot component.

The numeric constants live in ``spec/rules.json`` at the repository root (the single
source of truth shared with the TypeScript game). This module locates that file robustly
(independent of the current working directory), parses it into a typed, immutable
:class:`Rules` object and exposes it as the module-level constant :data:`RULES`.

``RULES`` supports both attribute access (``RULES.windows["GOOD"]``, ``RULES.good_window``)
and raw dictionary access (``RULES["windows"]["GOOD"]``) so callers may use either style.

The file location can be overridden with the ``BEATPILOT_RULES`` environment variable.
"""

from __future__ import annotations

import json
import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from types import MappingProxyType
from typing import Any

__all__ = [
    "JUDGMENTS",
    "HIT_JUDGMENTS",
    "Rules",
    "RULES",
    "find_rules_path",
    "load_rules",
    "repo_root",
    "rank",
    "judge_delta",
]

#: All judgment names, best first.
JUDGMENTS: tuple[str, ...] = ("PERFECT", "GREAT", "GOOD", "MISS")
#: Judgments obtainable from a timed press (ordered by window size).
HIT_JUDGMENTS: tuple[str, ...] = ("PERFECT", "GREAT", "GOOD")

_RULES_RELATIVE = Path("spec") / "rules.json"


def find_rules_path() -> Path:
    """Return the path of ``spec/rules.json``.

    Resolution order: ``$BEATPILOT_RULES``; the repository root derived from this file's
    location (``ai/beatpilot/rules.py`` -> ``<root>``); then every parent directory of this
    file and of the current working directory.

    Raises:
        FileNotFoundError: if the file cannot be found anywhere.
    """
    env = os.environ.get("BEATPILOT_RULES")
    if env:
        p = Path(env).expanduser()
        if p.is_file():
            return p.resolve()
        raise FileNotFoundError(f"BEATPILOT_RULES points to missing file: {p}")
    here = Path(__file__).resolve()
    candidates: list[Path] = [here.parents[2] / _RULES_RELATIVE]
    candidates += [d / _RULES_RELATIVE for d in here.parents]
    candidates += [d / _RULES_RELATIVE for d in (Path.cwd(), *Path.cwd().parents)]
    for c in candidates:
        if c.is_file():
            return c.resolve()
    raise FileNotFoundError("Could not locate spec/rules.json (set BEATPILOT_RULES)")


def repo_root() -> Path:
    """Return the repository root directory (the parent of ``spec/``)."""
    return find_rules_path().parent.parent


def _freeze(obj: Any) -> Any:
    """Recursively convert dicts/lists into read-only mappings/tuples."""
    if isinstance(obj, dict):
        return MappingProxyType({k: _freeze(v) for k, v in obj.items()})
    if isinstance(obj, list):
        return tuple(_freeze(v) for v in obj)
    return obj


@dataclass(frozen=True)
class Rules:
    """Typed, immutable view of ``spec/rules.json``.

    Attributes:
        lanes: number of lanes (4).
        default_keys: default key codes per lane.
        windows: max |delta| in ms per hit judgment (inclusive boundaries).
        weights: score weight per judgment (including MISS).
        hold_release_tolerance: a hold may be released this many ms before its end.
        min_hold_dur: minimum hold duration in ms.
        lane_gap_ms: minimum gap between consecutive notes of one lane.
        max_score: score for a perfect play.
        ranks: ``(rank, min_accuracy)`` pairs, best first.
        playfield: rendering constants (SPEC §5).
        raw: the original parsed JSON (read-only).
    """

    lanes: int
    default_keys: tuple[str, ...]
    windows: Mapping[str, int]
    weights: Mapping[str, float]
    hold_release_tolerance: int
    min_hold_dur: int
    lane_gap_ms: int
    max_score: int
    ranks: tuple[tuple[str, float], ...]
    playfield: Mapping[str, Any]
    raw: Mapping[str, Any] = field(repr=False)

    @property
    def good_window(self) -> int:
        """The widest hit window (GOOD) in ms; beyond it a head is a MISS."""
        return int(self.windows["GOOD"])

    def __getitem__(self, key: str) -> Any:
        """Dictionary-style access to the raw JSON (``RULES["windows"]``)."""
        return self.raw[key]

    def get(self, key: str, default: Any = None) -> Any:
        """Dictionary-style ``get`` on the raw JSON."""
        return self.raw.get(key, default)

    @classmethod
    def from_dict(cls, d: Mapping[str, Any]) -> Rules:
        """Build a :class:`Rules` from a parsed ``rules.json`` mapping."""
        return cls(
            lanes=int(d["lanes"]),
            default_keys=tuple(d["defaultKeys"]),
            windows=MappingProxyType({k: int(v) for k, v in d["windows"].items()}),
            weights=MappingProxyType({k: float(v) for k, v in d["weights"].items()}),
            hold_release_tolerance=int(d["holdReleaseTolerance"]),
            min_hold_dur=int(d["minHoldDur"]),
            lane_gap_ms=int(d["laneGapMs"]),
            max_score=int(d["maxScore"]),
            ranks=tuple((str(r), float(a)) for r, a in d["ranks"]),
            playfield=_freeze(dict(d["playfield"])),
            raw=_freeze(dict(d)),
        )


def load_rules(path: str | os.PathLike[str] | None = None) -> Rules:
    """Load and parse a rules file (defaults to the repository's ``spec/rules.json``)."""
    p = Path(path) if path is not None else find_rules_path()
    with open(p, encoding="utf-8") as f:
        return Rules.from_dict(json.load(f))


#: The repository rules, loaded once at import time.
RULES: Rules = load_rules()


def judge_delta(abs_ms: float, rules: Rules = RULES) -> str | None:
    """Map an absolute timing error to a hit judgment.

    Boundaries are inclusive: ``|delta| == 35`` is PERFECT, ``== 110`` is GOOD.
    Returns ``None`` when outside the GOOD window (the press would be a ghost tap).
    """
    a = abs(abs_ms)
    for name in HIT_JUDGMENTS:
        if a <= rules.windows[name]:
            return name
    return None


def rank(accuracy: float, rules: Rules = RULES) -> str:
    """Return the letter rank for an accuracy percentage (S ≥ 95, A ≥ 90, ... else D).

    Comparison uses a 1e-9 tolerance (SPEC §3.1) so float noise like 94.99999999999999 ranks S.
    """
    for letter, threshold in rules.ranks:
        if accuracy >= threshold - 1e-9:
            return letter
    return rules.ranks[-1][0]
