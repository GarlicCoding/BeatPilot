"""Chart model, validation and (de)serialisation (SPEC §2).

A chart file looks like::

    {"version": 1,
     "meta": {"id": "...", "title": "...", "artist": "...", "bpm": 128, "offsetMs": 0,
              "level": 5, "lengthMs": 60000, "audio": {"type": "synth", "seed": 7, "style": "x"}},
     "notes": [{"t": 1875, "lane": 0, "type": "tap"},
               {"t": 2343, "lane": 2, "type": "hold", "dur": 468}]}

Validation rules — identical to ``parseChart`` in ``game/src/core/chart.ts`` (the reference) and
``spec/chart.schema.json``; the shared fixtures in ``spec/chart_cases/`` are run by both suites:

* ``version == 1``;
* ``meta.id`` is a lowercase slug ``^[a-z0-9][a-z0-9_-]*$``; ``title``/``artist`` non-blank strings;
  ``bpm`` finite, ``0 < bpm <= 1000``; ``offsetMs`` finite; ``level`` integer ``1..20``;
  ``lengthMs`` integer ``> 0``; ``audio`` is ``{type: synth, seed: int, style}`` or
  ``{type: file, src}`` (non-blank strings). NaN/Infinity (accepted by Python's ``json``) and
  bools are rejected wherever a number is expected;
* ``notes`` is a non-empty array; every note has integer ``t >= 0``, integer ``lane`` in
  ``0..lanes-1`` and ``type`` in ``tap|hold``; holds have integer ``dur >= minHoldDur``; taps have
  no ``dur`` (``0`` is tolerated and dropped; ``null`` is rejected);
* notes are sorted by ``(t, lane)``;
* within a lane, ``next.t > prev.t + prev.dur + laneGapMs`` (this also rejects duplicates).

Errors are :class:`ChartError` with ``.path`` (e.g. ``notes[3].lane``), as in TypeScript.
"""

from __future__ import annotations

import json
import math
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TypeGuard

from .rules import RULES, Rules

__all__ = [
    "ChartError",
    "Note",
    "Chart",
    "validate_chart",
    "chart_from_dict",
    "chart_to_dict",
    "load_chart",
    "save_chart",
    "NOTE_TYPES",
]

NOTE_TYPES: tuple[str, ...] = ("tap", "hold")

#: Chart format version understood by this module.
CHART_VERSION = 1

#: Chart ids double as file names and URL segments (same pattern as ``chart.ts``).
ID_PATTERN = re.compile(r"[a-z0-9][a-z0-9_-]*")

#: Characters removed by JavaScript's ``String.prototype.trim`` (ECMAScript WhiteSpace and
#: LineTerminator). Python's ``str.strip`` uses a different set (e.g. it strips ``\x1c``-``\x1f``
#: but not U+FEFF), so blank-string checks use this set to match ``parseChart`` exactly.
_JS_WHITESPACE = frozenset(
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008"
    "\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)

#: Sentinel for "key absent" (JavaScript ``undefined``), distinct from JSON ``null``.
_MISSING: Any = object()


class ChartError(ValueError):
    """Raised when a chart document violates SPEC §2.

    ``path`` is a JSON-ish location such as ``notes[3].lane`` (``None`` for file-level errors);
    the message is ``"<path>: <detail>"``, exactly like ``ChartError`` in ``chart.ts``.
    """

    def __init__(self, message: str, path: str | None = None) -> None:
        super().__init__(f"{path}: {message}" if path else message)
        self.path = path


@dataclass
class Note:
    """A single note. ``t`` is the hit time in ms; ``dur`` is only meaningful for holds."""

    t: int
    lane: int
    type: str = "tap"
    dur: int = 0

    @property
    def is_hold(self) -> bool:
        """True for hold notes."""
        return self.type == "hold"

    @property
    def end(self) -> int:
        """End time in ms (``t + dur`` for holds, ``t`` for taps)."""
        return self.t + (self.dur if self.is_hold else 0)

    def to_dict(self) -> dict[str, Any]:
        """Serialise to the chart-file representation."""
        d: dict[str, Any] = {"t": self.t, "lane": self.lane, "type": self.type}
        if self.is_hold:
            d["dur"] = self.dur
        return d


@dataclass
class Chart:
    """A parsed chart: metadata dict plus a list of notes sorted by ``(t, lane)``."""

    meta: dict[str, Any]
    notes: list[Note] = field(default_factory=list)
    version: int = 1

    @property
    def id(self) -> str:
        """Chart id from metadata (empty string if absent)."""
        return str(self.meta.get("id", ""))

    @property
    def total_judgments(self) -> int:
        """``N = taps + 2 * holds`` (SPEC §3)."""
        return sum(2 if n.is_hold else 1 for n in self.notes)

    @property
    def duration_ms(self) -> int:
        """Time of the last note end (0 for an empty chart)."""
        return max((n.end for n in self.notes), default=0)

    def to_dict(self) -> dict[str, Any]:
        """Serialise to a JSON-compatible dict."""
        return chart_to_dict(self)


# ---------------------------------------------------------------------------------------------
# Validation helpers — a line-by-line port of the helpers in game/src/core/chart.ts so that both
# sides accept/reject the same documents and report the same error path (spec/chart_cases/).
# ---------------------------------------------------------------------------------------------


def _is_number(v: Any) -> TypeGuard[int | float]:
    """JavaScript ``typeof v === 'number'``: ints and floats, but not bools."""
    return isinstance(v, int | float) and not isinstance(v, bool)


def _is_integer(v: int | float) -> bool:
    """JavaScript ``Number.isInteger`` for an already-finite number (``2.0`` counts)."""
    return isinstance(v, int) or v.is_integer()


def _fmt_num(v: int | float) -> str:
    """Format a number the way JavaScript's ``String(v)`` does for common values."""
    if isinstance(v, float):
        if math.isnan(v):
            return "NaN"
        if math.isinf(v):
            return "Infinity" if v > 0 else "-Infinity"
        if v.is_integer() and abs(v) < 1e21:
            return str(int(v))
    return repr(v)


def _is_blank(s: str) -> bool:
    """JavaScript ``s.trim() === ''``."""
    return all(ch in _JS_WHITESPACE for ch in s)


def _describe(v: Any) -> str:
    """Short description of a bad value, matching ``describe`` in ``chart.ts``."""
    if v is _MISSING:
        return "undefined"
    if v is None:
        return "null"
    if isinstance(v, list):
        return "array"
    if isinstance(v, bool):
        return "boolean"
    if _is_number(v):
        return _fmt_num(v) if not math.isfinite(v) else f"number {_fmt_num(v)}"
    if isinstance(v, str):
        shown = v[:40] + "…" if len(v) > 40 else v
        return f"string {json.dumps(shown, ensure_ascii=False)}"
    if isinstance(v, Mapping):
        return "object"
    return type(v).__name__


def _require_object(v: Any, path: str) -> Mapping[str, Any]:
    if not isinstance(v, Mapping):
        raise ChartError(f"expected an object, got {_describe(v)}", path)
    return v


def _require_string(o: Mapping[str, Any], key: str, path: str) -> str:
    p = f"{path}.{key}"
    v = o.get(key, _MISSING)
    if not isinstance(v, str):
        raise ChartError(f"expected a string, got {_describe(v)}", p)
    if _is_blank(v):
        raise ChartError("must not be empty", p)
    return v


def _require_number(
    o: Mapping[str, Any],
    key: str,
    path: str,
    *,
    integer: bool = False,
    minimum: float | None = None,
    maximum: float | None = None,
    exclusive_min: float | None = None,
) -> int | float:
    p = f"{path}.{key}"
    v = o.get(key, _MISSING)
    if not _is_number(v) or not math.isfinite(v):
        raise ChartError(f"expected a finite number, got {_describe(v)}", p)
    if integer and not _is_integer(v):
        raise ChartError(f"expected an integer, got {_fmt_num(v)}", p)
    if minimum is not None and v < minimum:
        raise ChartError(f"must be >= {_fmt_num(minimum)}, got {_fmt_num(v)}", p)
    if maximum is not None and v > maximum:
        raise ChartError(f"must be <= {_fmt_num(maximum)}, got {_fmt_num(v)}", p)
    if exclusive_min is not None and v <= exclusive_min:
        raise ChartError(f"must be > {_fmt_num(exclusive_min)}, got {_fmt_num(v)}", p)
    return int(v) if integer else v


def _validate_audio(v: Any, path: str) -> None:
    a = _require_object(v, path)
    atype = a.get("type", _MISSING)
    if atype == "synth":
        _require_number(a, "seed", path, integer=True)
        _require_string(a, "style", path)
    elif atype == "file":
        _require_string(a, "src", path)
    else:
        raise ChartError(f'expected "synth" or "file", got {_describe(atype)}', f"{path}.type")


def _validate_meta(v: Any) -> None:
    path = "meta"
    m = _require_object(v, path)
    chart_id = _require_string(m, "id", path)
    if not ID_PATTERN.fullmatch(chart_id):
        shown = json.dumps(chart_id, ensure_ascii=False)
        raise ChartError(
            f'must be a lowercase slug (a-z, 0-9, "-", "_"), got {shown}', f"{path}.id"
        )
    _require_string(m, "title", path)
    _require_string(m, "artist", path)
    _require_number(m, "bpm", path, exclusive_min=0, maximum=1000)
    _require_number(m, "offsetMs", path)
    _require_number(m, "level", path, integer=True, minimum=1, maximum=20)
    _require_number(m, "lengthMs", path, integer=True, exclusive_min=0)
    _validate_audio(m.get("audio", _MISSING), f"{path}.audio")


def _parse_note(i: int, raw: Any, rules: Rules) -> Note:
    path = f"notes[{i}]"
    n = _require_object(raw, path)
    t = int(_require_number(n, "t", path, integer=True, minimum=0))
    lane = int(_require_number(n, "lane", path, integer=True, minimum=0, maximum=rules.lanes - 1))
    ntype = n.get("type", _MISSING)
    if ntype not in NOTE_TYPES or not isinstance(ntype, str):
        raise ChartError(f'expected "tap" or "hold", got {_describe(ntype)}', f"{path}.type")
    dur_raw = n.get("dur", _MISSING)
    if ntype == "hold":
        if dur_raw is _MISSING:
            raise ChartError('hold notes require "dur"', f"{path}.dur")
        dur = int(_require_number(n, "dur", path, integer=True))
        if dur < rules.min_hold_dur:
            raise ChartError(
                f"hold duration must be >= {rules.min_hold_dur} ms, got {dur}", f"{path}.dur"
            )
        return Note(t=t, lane=lane, type="hold", dur=dur)
    # Taps carry no duration. `dur: 0` is tolerated (some serializers emit a default) and dropped.
    if dur_raw is not _MISSING and not (_is_number(dur_raw) and dur_raw == 0):
        raise ChartError(
            f"tap notes must not have a duration, got {_describe(dur_raw)}", f"{path}.dur"
        )
    return Note(t=t, lane=lane, type="tap", dur=0)


def validate_chart(data: Mapping[str, Any], rules: Rules = RULES) -> Chart:
    """Validate an untrusted chart document and return the parsed :class:`Chart`.

    Implements exactly the rules of ``parseChart`` in ``game/src/core/chart.ts`` (without its
    ``autoSort`` option); ``spec/chart_cases/`` holds shared fixtures that both test suites run.

    Raises:
        ChartError: describing the first problem found; ``err.path`` locates it.
    """
    root = _require_object(data, "(root)")
    version = root.get("version", _MISSING)
    if not (_is_number(version) and version == CHART_VERSION):
        raise ChartError(
            f"unsupported chart version {_describe(version)} (expected {CHART_VERSION})",
            "version",
        )
    _validate_meta(root.get("meta", _MISSING))

    raw_notes = root.get("notes", _MISSING)
    if not isinstance(raw_notes, list):
        raise ChartError(f"expected an array, got {_describe(raw_notes)}", "notes")
    if not raw_notes:
        raise ChartError("chart has no notes", "notes")
    notes = [_parse_note(i, n, rules) for i, n in enumerate(raw_notes)]

    for i in range(1, len(notes)):
        a, b = notes[i - 1], notes[i]
        if (b.t, b.lane) < (a.t, a.lane):
            raise ChartError(
                f"notes must be sorted by t then lane: (t={b.t}, lane={b.lane}) comes after "
                f"(t={a.t}, lane={a.lane}) at notes[{i - 1}]",
                f"notes[{i}]",
            )

    # Same-lane spacing: next.t must be strictly greater than prev.t + prev.dur + laneGapMs.
    last_in_lane: dict[int, tuple[int, Note]] = {}
    for i, note in enumerate(notes):
        prev_entry = last_in_lane.get(note.lane)
        if prev_entry is not None:
            j, prev = prev_entry
            min_t = prev.end + rules.lane_gap_ms
            if note.t <= min_t:
                what = f"hold ending at {prev.end}" if prev.is_hold else f"tap at {prev.t}"
                raise ChartError(
                    f"overlaps notes[{j}] in lane {note.lane} ({what}); "
                    f"t must be > {min_t} (gap {rules.lane_gap_ms} ms), got {note.t}",
                    f"notes[{i}]",
                )
        last_in_lane[note.lane] = (i, note)

    return Chart(meta=dict(root["meta"]), notes=notes, version=CHART_VERSION)


def chart_from_dict(data: Mapping[str, Any], rules: Rules = RULES) -> Chart:
    """Alias of :func:`validate_chart` (parse + validate)."""
    return validate_chart(data, rules)


def chart_to_dict(chart: Chart) -> dict[str, Any]:
    """Serialise a chart to a JSON-compatible dict (the inverse of :func:`validate_chart`)."""
    return {
        "version": chart.version,
        "meta": dict(chart.meta),
        "notes": [n.to_dict() for n in chart.notes],
    }


def load_chart(path: str | os.PathLike[str], rules: Rules = RULES) -> Chart:
    """Read and validate a chart JSON file."""
    with open(path, encoding="utf-8") as f:
        try:
            data = json.load(f)
        except json.JSONDecodeError as e:
            raise ChartError(f"invalid JSON in {path}: {e}") from e
    return validate_chart(data, rules)


def save_chart(chart: Chart, path: str | os.PathLike[str], validate: bool = True) -> None:
    """Write a chart to ``path`` as pretty JSON (one note per line).

    Args:
        chart: the chart to save.
        path: destination file (parent directories are created).
        validate: re-validate the serialised chart first (raises :class:`ChartError`).
    """
    d = chart_to_dict(chart)
    if validate:
        validate_chart(d)
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    notes_txt = ",\n".join("    " + json.dumps(n, ensure_ascii=False) for n in d["notes"])
    text = (
        "{\n"
        f'  "version": {d["version"]},\n'
        f'  "meta": {json.dumps(d["meta"], ensure_ascii=False)},\n'
        '  "notes": [\n' + notes_txt + ("\n" if notes_txt else "") + "  ]\n}\n"
    )
    p.write_text(text, encoding="utf-8")
