"""Pattern-based procedural chart generation (module P7).

``generate_chart`` turns a tempo, a length, a difficulty level (1-10) and a seed into a playable,
musically structured chart that satisfies every rule of SPEC section 2:

* notes sit on the beat grid (quarters / 8ths at low levels, 16ths at high levels);
* the song is split into 8-bar sections (intro / verse / build / drop / break / outro) whose
  density follows a typical arrangement curve;
* inside a section, bars repeat in an ``A A B A' A A B C`` phrase so patterns are learnable;
* lane movement follows recognisable shapes (stairs, zig-zags, trills, bounces);
* holds are placed on strong beats, chords only appear at level >= 7;
* no two notes overlap in one lane (``laneGapMs``) and jacks (same lane twice in a row) are
  avoided at low and mid levels;
* the output is fully deterministic for a given ``(bpm, length_ms, level, seed, style)``.

If P1's :mod:`beatpilot.chart` is importable its ``Note`` / ``Chart`` dataclasses are used,
otherwise structurally identical local fallbacks are defined.
"""

from __future__ import annotations

import json
import math
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

# ----------------------------------------------------------------------------------------------
# Shared constants (mirrors spec/rules.json; read from P1's RULES when available)
# ----------------------------------------------------------------------------------------------
LANES = 4
LANE_GAP_MS = 60
MIN_HOLD_DUR = 100
try:  # pragma: no cover - depends on parallel module availability
    from .rules import RULES as _RULES  # type: ignore

    LANES = int(_RULES.get("lanes", LANES))
    LANE_GAP_MS = int(_RULES.get("laneGapMs", LANE_GAP_MS))
    MIN_HOLD_DUR = int(_RULES.get("minHoldDur", MIN_HOLD_DUR))
except Exception:  # noqa: BLE001 - any import/shape problem falls back to the SPEC defaults
    pass

try:  # pragma: no cover - depends on parallel module availability
    from .chart import Chart, Note  # type: ignore
except Exception:  # noqa: BLE001

    @dataclass
    class Note:  # type: ignore[no-redef]
        """A single note (fallback mirror of ``beatpilot.chart.Note``)."""

        t: int
        lane: int
        type: str
        dur: int = 0

    @dataclass
    class Chart:  # type: ignore[no-redef]
        """A chart (fallback mirror of ``beatpilot.chart.Chart``)."""

        meta: dict
        notes: list = field(default_factory=list)


class ChartRuleError(ValueError):
    """Raised by :func:`check_chart_dict` when a chart violates SPEC section 2."""


SLOTS_PER_BAR = 16  # 16th-note grid, 4/4 time
SECTION_BARS = 8

SECTION_DENSITY: dict[str, float] = {
    "intro": 0.55,
    "verse": 0.8,
    "build": 0.95,
    "drop": 1.2,
    "break": 0.6,
    "outro": 0.5,
}

PHRASE = ("A", "A", "B", "A2", "A", "A", "B", "C")

PATTERN_KINDS = ("stair_up", "stair_down", "zigzag", "trill", "bounce", "random")

STYLE_PATTERN_WEIGHTS: dict[str, dict[str, float]] = {
    "chill": {"stair_up": 3, "stair_down": 3, "bounce": 2, "zigzag": 1, "trill": 0.5, "random": 1},
    "pop": {"stair_up": 2, "stair_down": 2, "bounce": 2, "zigzag": 2, "trill": 1, "random": 1},
    "electro": {"stair_up": 2, "stair_down": 2, "bounce": 1, "zigzag": 2, "trill": 2, "random": 1},
    "breaks": {"stair_up": 1, "stair_down": 1, "bounce": 2, "zigzag": 2, "trill": 2, "random": 2},
    "dnb": {"stair_up": 1, "stair_down": 1, "bounce": 1, "zigzag": 2, "trill": 3, "random": 2},
}

STYLE_HOLD_MULT: dict[str, float] = {
    "chill": 1.6,
    "pop": 1.1,
    "electro": 1.0,
    "breaks": 0.8,
    "dnb": 0.8,
}


@dataclass(frozen=True)
class LevelParams:
    """Difficulty knobs derived from a 1-10 level."""

    level: int
    p_quarter: float  # base probability of a note on a beat
    p_eighth: float  # ... on an 8th off-beat
    p_sixteenth: float  # ... on a 16th position
    hold_p: float  # probability a beat note becomes a hold
    hold_slots: tuple[int, ...]  # hold lengths in 16ths
    chord_p: float  # probability a beat note becomes a chord
    max_chord: int
    jack_min_ms: float  # min spacing for a same-lane repeat; inf = never
    solo_during_hold: bool  # True: no other notes while a hold is active

    @staticmethod
    def for_level(level: int) -> LevelParams:
        """Build parameters for ``level`` (clamped to 1..10)."""
        lv = int(min(10, max(1, level)))
        return LevelParams(
            level=lv,
            p_quarter=min(1.0, 0.72 + 0.03 * lv),
            p_eighth=min(0.9, 0.1 + 0.08 * lv) if lv >= 2 else 0.08,
            p_sixteenth=max(0.0, (lv - 4) * 0.09),
            hold_p=0.18 if lv <= 3 else (0.12 if lv <= 6 else 0.08),
            hold_slots=(4, 6, 8) if lv <= 4 else (2, 4, 6, 8),
            chord_p=0.0 if lv < 7 else (lv - 6) * 0.07,
            max_chord=1 if lv < 7 else (2 if lv < 9 else 3),
            jack_min_ms=math.inf if lv <= 6 else (0.0 if lv >= 9 else -1.0),  # -1 => half beat
            solo_during_hold=lv <= 3,
        )


@dataclass
class _Event:
    """One template event inside a bar (relative 16th slot)."""

    slot: int
    lanes: list[int]
    hold_slots: int = 0


# ----------------------------------------------------------------------------------------------
# Song structure
# ----------------------------------------------------------------------------------------------
def section_plan(n_bars: int) -> list[str]:
    """Return a section label for every bar (8-bar sections, intro..outro)."""
    n_sections = max(1, math.ceil(n_bars / SECTION_BARS))
    if n_sections == 1:
        labels = ["verse"]
    elif n_sections == 2:
        labels = ["intro", "drop"]
    else:
        middle_cycle = ["verse", "drop", "build", "drop", "break", "drop"]
        middle = [middle_cycle[i % len(middle_cycle)] for i in range(n_sections - 2)]
        if middle[-1] != "drop" and len(middle) >= 2:
            middle[-1] = "drop"
        labels = ["intro", *middle, "outro"]
    return [labels[min(b // SECTION_BARS, len(labels) - 1)] for b in range(n_bars)]


def _slot_class(slot: int) -> str:
    if slot % 4 == 0:
        return "q"
    if slot % 2 == 0:
        return "e"
    return "s"


def _lane_sequence(kind: str, n: int, rng: np.random.Generator) -> list[int]:
    """Lane order for a pattern shape (before conflict resolution)."""
    start = int(rng.integers(LANES))
    if kind == "stair_up":
        return [(start + i) % LANES for i in range(n)]
    if kind == "stair_down":
        return [(start - i) % LANES for i in range(n)]
    if kind == "zigzag":
        seq = [0, 2, 1, 3] if rng.random() < 0.5 else [3, 1, 2, 0]
        return [seq[(start + i) % 4] for i in range(n)]
    if kind == "trill":
        a = start
        b = (a + int(rng.integers(1, LANES))) % LANES
        return [a if i % 2 == 0 else b for i in range(n)]
    if kind == "bounce":
        cycle = [0, 1, 2, 3, 2, 1]
        return [cycle[(start + i) % len(cycle)] for i in range(n)]
    # random walk without immediate repeats
    out: list[int] = []
    prev = -1
    for _ in range(n):
        choices = [lane for lane in range(LANES) if lane != prev]
        prev = int(rng.choice(choices))
        out.append(prev)
    return out


def _make_template(
    rng: np.random.Generator, lp: LevelParams, density: float, style: str, ramp: float = 1.0
) -> list[_Event]:
    """Generate one bar of rhythm + lanes + holds + chords."""
    base = {"q": lp.p_quarter, "e": lp.p_eighth, "s": lp.p_sixteenth}
    slots: list[int] = []
    for slot in range(SLOTS_PER_BAR):
        p = min(1.0, base[_slot_class(slot)] * density * ramp)
        if rng.random() < p:
            slots.append(slot)
    if not slots:
        slots = [0]
    # 16ths come in musical pairs: a lone 16th gets its neighbouring 8th
    if lp.p_sixteenth > 0:
        filled = set(slots)
        for s in list(filled):
            if s % 2 == 1 and (s - 1) not in filled and rng.random() < 0.5:
                filled.add(s - 1)
        slots = sorted(filled)

    weights = STYLE_PATTERN_WEIGHTS.get(style, STYLE_PATTERN_WEIGHTS["electro"])
    kinds = list(weights)
    w = np.array([weights[k] for k in kinds], dtype=float)
    kind = kinds[int(rng.choice(len(kinds), p=w / w.sum()))]
    lanes = _lane_sequence(kind, len(slots), rng)

    hold_p = lp.hold_p * STYLE_HOLD_MULT.get(style, 1.0)
    events: list[_Event] = []
    skip_until = -1
    for slot, lane in zip(slots, lanes, strict=True):
        if slot < skip_until:
            continue
        ev = _Event(slot=slot, lanes=[lane])
        if _slot_class(slot) == "q" and rng.random() < hold_p:
            ev.hold_slots = int(rng.choice(lp.hold_slots))
            if lp.solo_during_hold:
                skip_until = slot + ev.hold_slots + 2  # leave a breath after the release
        elif _slot_class(slot) == "q" and lp.max_chord > 1 and rng.random() < lp.chord_p * density:
            size = 2 if (lp.max_chord < 3 or rng.random() < 0.8) else 3
            others = [x for x in range(LANES) if x != lane]
            rng.shuffle(others)
            # prefer the mirrored lane (classic "jump" shape)
            mirror = LANES - 1 - lane
            if mirror in others:
                others.remove(mirror)
                others.insert(0, mirror)
            ev.lanes = [lane, *others[: size - 1]]
        events.append(ev)
    return events


# ----------------------------------------------------------------------------------------------
# Placement with rule enforcement
# ----------------------------------------------------------------------------------------------
class _Placer:
    """Places template events on the absolute timeline while enforcing SPEC and level rules."""

    def __init__(self, lp: LevelParams, beat_ms: float, last_t: int) -> None:
        self.lp = lp
        self.beat_ms = beat_ms
        self.last_t = last_t
        self.lane_end = [-(10**9)] * LANES  # t + dur of last note per lane
        self.prev_lanes: list[int] = []
        self.prev_t = -(10**9)
        self.hold_until = -(10**9)  # end of the latest active hold (any lane)
        self.notes: list[Note] = []

    def _jack_ok(self, lane: int, t: int) -> bool:
        if lane not in self.prev_lanes:
            return True
        jm = self.lp.jack_min_ms
        if jm == math.inf:
            return False
        min_gap = self.beat_ms / 2 if jm < 0 else jm
        return (t - self.prev_t) >= min_gap

    def _lane_free(self, lane: int, t: int) -> bool:
        return t > self.lane_end[lane] + LANE_GAP_MS

    def place(self, t: int, lanes: Sequence[int], dur: int, slot_class: str) -> None:
        if t > self.last_t:
            return
        if t < self.hold_until + LANE_GAP_MS:
            if self.lp.solo_during_hold:
                return
            if self.lp.level <= 6 and slot_class == "s":
                return
        dur = min(dur, self.last_t - t)
        if dur < MIN_HOLD_DUR:
            dur = 0
        is_chord = len(lanes) > 1
        chosen: list[int] = []
        for pref in lanes:
            order = sorted(range(LANES), key=lambda x: (abs(x - pref), x))
            for lane in order:
                if lane in chosen or not self._lane_free(lane, t):
                    continue
                if not is_chord and not self._jack_ok(lane, t):
                    continue
                chosen.append(lane)
                break
        if not chosen:
            return
        if dur and len(chosen) > 1:
            dur = 0  # never chord + hold together
        for lane in chosen:
            if dur:
                self.notes.append(Note(t=int(t), lane=int(lane), type="hold", dur=int(dur)))
                self.lane_end[lane] = t + dur
                self.hold_until = max(self.hold_until, t + dur)
            else:
                self.notes.append(Note(t=int(t), lane=int(lane), type="tap"))
                self.lane_end[lane] = t
        self.prev_lanes = chosen
        self.prev_t = t


def generate_chart(
    bpm: float,
    length_ms: int,
    level: int,
    seed: int,
    style: str = "electro",
    *,
    chart_id: str | None = None,
    title: str | None = None,
    artist: str = "BeatPilot Synth",
    offset_ms: int = 0,
) -> Chart:
    """Generate a deterministic, pattern-based chart.

    Args:
        bpm: tempo in beats per minute (4/4 time is assumed).
        length_ms: song length in ms (``meta.lengthMs``); notes end two beats before it.
        level: difficulty 1..10 (controls grid resolution, density, holds, chords, jacks).
        seed: RNG seed; also stored as the synth audio seed.
        style: musical style tag (``chill``, ``pop``, ``electro``, ``breaks``, ``dnb``); biases
            lane shapes and hold frequency and is passed to the synth.
        chart_id: ``meta.id`` (default ``gen-<level>-<seed>``).
        title: ``meta.title`` (default derived from the id).
        artist: ``meta.artist``.
        offset_ms: ``meta.offsetMs`` - time of beat 0.

    Returns:
        A :class:`Chart` whose notes satisfy SPEC section 2 (see :func:`check_chart_dict`).
    """
    if bpm <= 0 or length_ms <= 0:
        raise ValueError("bpm and length_ms must be positive")
    lp = LevelParams.for_level(level)
    rng = np.random.default_rng(
        [int(seed) & 0xFFFFFFFF, lp.level, int(round(bpm * 1000)), int(length_ms)]
    )
    beat_ms = 60000.0 / bpm
    bar_ms = 4 * beat_ms
    slot_ms = beat_ms / 4
    last_t = int(length_ms - 2 * beat_ms)
    n_bars = max(1, int((length_ms - offset_ms - 2 * beat_ms) // bar_ms))
    labels = section_plan(n_bars)
    placer = _Placer(lp, beat_ms, last_t)

    for sec_start in range(0, n_bars, SECTION_BARS):
        label = labels[sec_start]
        density = SECTION_DENSITY[label]
        templates: dict[str, list[_Event]] = {}
        for i in range(min(SECTION_BARS, n_bars - sec_start)):
            bar = sec_start + i
            if bar == 0:
                continue  # one bar of lead-in
            key = PHRASE[i]
            ramp = 1.0
            if label == "build":
                ramp = 0.8 + 0.06 * i  # rising tension
                key = f"{key}{i}"  # every build bar is fresh
            if label == "intro" and i < 2:
                ramp = 0.7
            if key not in templates:
                templates[key] = _make_template(rng, lp, density, style, ramp)
            bar_start = offset_ms + bar * bar_ms
            is_final_bar = bar == n_bars - 1
            for ev in templates[key]:
                if is_final_bar and ev.slot > 0:
                    continue
                t = int(round(bar_start + ev.slot * slot_ms))
                hold_slots = ev.hold_slots
                lanes = ev.lanes
                if is_final_bar and ev.slot == 0:
                    # closing long note
                    hold_slots = SLOTS_PER_BAR - 4
                    lanes = lanes[:1]
                dur = int(round(hold_slots * slot_ms)) if hold_slots else 0
                placer.place(t, lanes, dur, _slot_class(ev.slot))

    notes = sorted(placer.notes, key=lambda n: (n.t, n.lane))
    cid = chart_id or f"gen-{lp.level}-{seed}"
    meta: dict[str, Any] = {
        "id": cid,
        "title": title or cid.replace("-", " ").title(),
        "artist": artist,
        "bpm": bpm,
        "offsetMs": int(offset_ms),
        "level": lp.level,
        "lengthMs": int(length_ms),
        "audio": {"type": "synth", "seed": int(seed), "style": style},
    }
    return Chart(meta=meta, notes=notes)


# ----------------------------------------------------------------------------------------------
# Serialisation & validation helpers
# ----------------------------------------------------------------------------------------------
def note_to_dict(note: Any) -> dict[str, Any]:
    """Serialise a ``Note`` (or note dict) to the SPEC JSON shape."""
    if isinstance(note, dict):
        t, lane, typ, dur = note["t"], note["lane"], note.get("type", "tap"), note.get("dur", 0)
    else:
        t, lane, typ, dur = note.t, note.lane, note.type, getattr(note, "dur", 0)
    d: dict[str, Any] = {"t": int(t), "lane": int(lane), "type": str(typ)}
    if typ == "hold":
        d["dur"] = int(dur or 0)
    return d


def chart_to_dict(chart: Any) -> dict[str, Any]:
    """Serialise a ``Chart`` (or chart dict) to the SPEC section 2 JSON object."""
    if isinstance(chart, dict):
        meta, notes = chart["meta"], chart["notes"]
    else:
        meta, notes = chart.meta, chart.notes
    return {"version": 1, "meta": dict(meta), "notes": [note_to_dict(n) for n in notes]}


def check_chart_dict(d: dict[str, Any]) -> None:
    """Validate a chart dict against SPEC section 2; raise :class:`ChartRuleError` on violation."""
    if d.get("version") != 1:
        raise ChartRuleError("version must be 1")
    meta = d.get("meta")
    if not isinstance(meta, dict):
        raise ChartRuleError("meta missing")
    for key in ("id", "title", "artist", "bpm", "offsetMs", "level", "lengthMs", "audio"):
        if key not in meta:
            raise ChartRuleError(f"meta.{key} missing")
    notes = d.get("notes")
    if not isinstance(notes, list):
        raise ChartRuleError("notes must be a list")
    prev_key: tuple[int, int] | None = None
    lane_end: dict[int, int] = {}
    for i, n in enumerate(notes):
        t, lane, typ = n.get("t"), n.get("lane"), n.get("type")
        if not isinstance(t, int) or t < 0:
            raise ChartRuleError(f"note {i}: t must be a non-negative int")
        if lane not in range(LANES):
            raise ChartRuleError(f"note {i}: bad lane {lane}")
        if typ not in ("tap", "hold"):
            raise ChartRuleError(f"note {i}: bad type {typ}")
        dur = 0
        if typ == "hold":
            dur = n.get("dur")
            if not isinstance(dur, int) or dur < MIN_HOLD_DUR:
                raise ChartRuleError(f"note {i}: hold dur must be int >= {MIN_HOLD_DUR}")
        sort_key = (t, lane)
        if prev_key is not None and sort_key <= prev_key:
            raise ChartRuleError(f"note {i}: notes not sorted by (t, lane) / duplicate")
        prev_key = sort_key
        if lane in lane_end and not t > lane_end[lane] + LANE_GAP_MS:
            raise ChartRuleError(f"note {i}: overlaps previous note in lane {lane}")
        lane_end[lane] = t + dur


def save_chart_json(chart: Any, path: str | Path) -> dict[str, Any]:
    """Validate and write a chart to ``path`` (compact one-note-per-line JSON). Returns the dict."""
    d = chart_to_dict(chart)
    check_chart_dict(d)
    try:  # cross-check with P1's validator when it exists
        from .chart import validate_chart  # type: ignore

        validate_chart(d)
    except ImportError:
        pass
    lines = [json.dumps(n, separators=(",", ":")) for n in d["notes"]]
    body = (
        '{\n  "version": 1,\n  "meta": '
        + json.dumps(d["meta"])
        + ',\n  "notes": [\n    '
        + ",\n    ".join(lines)
        + "\n  ]\n}\n"
    )
    Path(path).write_text(body, encoding="utf-8")
    return d


def count_jacks(notes: Iterable[Any]) -> int:
    """Count consecutive single notes that repeat the previous lane (chords excluded)."""
    by_t: dict[int, list[int]] = {}
    for n in notes:
        d = note_to_dict(n)
        by_t.setdefault(d["t"], []).append(d["lane"])
    jacks = 0
    prev: list[int] = []
    for t in sorted(by_t):
        lanes = by_t[t]
        if len(lanes) == 1 and len(prev) == 1 and lanes[0] == prev[0]:
            jacks += 1
        prev = lanes
    return jacks
