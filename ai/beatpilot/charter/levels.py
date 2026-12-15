"""Difficulty profiles: how the charter's knobs scale with chart level (1..10)."""

from __future__ import annotations

from dataclasses import dataclass

__all__ = ["LevelProfile", "level_profile"]


@dataclass(frozen=True)
class LevelProfile:
    """Charting parameters for one difficulty level.

    Beat-relative values are multiplied by the detected beat period.
    """

    level: int
    subdiv: int
    """Quantisation grid per beat: 1 = 1/4 notes, 2 = 1/8, 4 = 1/16."""
    max_nps: float
    """Maximum notes (chord members included) per second in any 2-second window."""
    min_gap_beats: float
    """Minimum time between consecutive note *times* (chords share a time)."""
    jack_min_beats: float
    """Same-lane repeats closer than this are avoided (anti-jack)."""
    alt_beats: float
    """Consecutive notes closer than this should alternate hands (lanes 0-1 vs 2-3)."""
    hold_min_beats: float
    """Minimum sustain (beats) for an onset to become a hold."""
    max_holds: int
    """Maximum simultaneously active holds."""
    chord_frac: float
    """Fraction of the strongest on-beat onsets that get an extra chord note."""


def level_profile(level: int) -> LevelProfile:
    """Return the :class:`LevelProfile` for ``level`` (clamped to 1..10)."""
    lv = int(min(10, max(1, round(level))))
    if lv == 1:
        subdiv = 1
    elif lv <= 3:
        subdiv = 2
    else:
        subdiv = 4
    return LevelProfile(
        level=lv,
        subdiv=subdiv,
        max_nps=1.0 + 0.85 * lv,
        min_gap_beats={1: 1.0, 2: 0.5, 3: 0.5, 4: 0.5, 5: 0.25}.get(lv, 0.25),
        jack_min_beats=2.0 if lv <= 3 else (1.0 if lv <= 6 else 0.5),
        alt_beats=0.5 if lv <= 6 else 0.26,
        hold_min_beats=1.0 if lv <= 5 else 0.75,
        max_holds=1 if lv <= 5 else 2,
        chord_frac=0.0 if lv <= 5 else 0.04 * (lv - 5),
    )
