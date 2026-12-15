"""Beat-grid quantisation and density thinning of onset candidates."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

__all__ = ["Candidate", "quantize", "metric_weight", "thin_density"]


@dataclass
class Candidate:
    """A note candidate (one onset, possibly several merged onto one grid point)."""

    t: float
    """Quantised time in seconds."""
    grid: int
    """Index on the ``1/subdiv`` beat grid (0 = first beat at ``offset``; may be negative)."""
    strength: float
    """Onset strength (0..1)."""
    pitch: float
    """Dominant pitch in semitones (see :mod:`.features`)."""
    sustain_s: float
    """Measured sustain in seconds."""
    raw_t: float
    """Unquantised onset time in seconds."""
    salience: float = 0.0
    """Strength weighted by metrical position, used for thinning."""


def metric_weight(grid: int, subdiv: int) -> float:
    """Metrical-strength multiplier: downbeat > beat > 8th > 16th."""
    if subdiv <= 0:
        return 1.0
    if grid % (4 * subdiv) == 0:
        return 1.5
    if grid % subdiv == 0:
        return 1.3
    if subdiv % 2 == 0 and grid % (subdiv // 2) == 0:
        return 1.1
    return 1.0


def quantize(
    times: np.ndarray,
    strengths: np.ndarray,
    pitch: np.ndarray,
    sustain_s: np.ndarray,
    bpm: float,
    offset_s: float,
    subdiv: int,
    enabled: bool = True,
) -> list[Candidate]:
    """Snap onsets to the ``1/subdiv`` beat grid and merge onsets landing on the same point.

    When several onsets share a grid point the strongest one supplies pitch/raw time; strength
    and sustain take the maximum.  With ``enabled=False`` times are kept as detected (grid
    indices are still computed for metrical weighting).
    """
    step = 60.0 / bpm / subdiv
    by_grid: dict[int, Candidate] = {}
    for t, s, p, su in zip(times, strengths, pitch, sustain_s, strict=False):
        g = int(np.round((t - offset_s) / step))
        qt = offset_s + g * step if enabled else float(t)
        if qt < 0:
            g += int(np.ceil(-qt / step))
            qt = offset_s + g * step if enabled else 0.0
        c = by_grid.get(g) if enabled else None
        if c is None:
            key = g if enabled else len(by_grid) + 10**9
            by_grid[key] = Candidate(
                t=float(qt),
                grid=g,
                strength=float(s),
                pitch=float(p),
                sustain_s=float(su),
                raw_t=float(t),
            )
        else:
            if s > c.strength:
                c.pitch, c.raw_t = float(p), float(t)
            c.strength = max(c.strength, float(s))
            c.sustain_s = max(c.sustain_s, float(su))
    out = sorted(by_grid.values(), key=lambda c: c.t)
    for c in out:
        c.salience = c.strength * metric_weight(c.grid, subdiv)
    return out


def thin_density(
    cands: list[Candidate], min_gap_s: float, max_nps: float, window_s: float = 2.0
) -> list[Candidate]:
    """Keep the most salient candidates subject to spacing and density limits.

    Greedy, strongest first: a candidate is accepted if no accepted candidate is closer than
    ``min_gap_s`` (with a 2 ms tolerance for float grid times) and no ``window_s``-long window
    containing it would exceed ``max_nps * window_s`` notes.
    """
    if not cands:
        return []
    order = sorted(range(len(cands)), key=lambda i: -cands[i].salience)
    budget = max(1, int(np.floor(max_nps * window_s)))
    accepted_t: list[float] = []
    keep: list[int] = []
    tol = 0.002
    for i in order:
        t = cands[i].t
        j = int(np.searchsorted(accepted_t, t))
        if j > 0 and t - accepted_t[j - 1] < min_gap_s - tol:
            continue
        if j < len(accepted_t) and accepted_t[j] - t < min_gap_s - tol:
            continue
        # densest window containing t: check windows [w, w + window] for w in accepted times near t
        lo = int(np.searchsorted(accepted_t, t - window_s))
        hi = int(np.searchsorted(accepted_t, t + window_s, side="right"))
        local = accepted_t[lo:j] + [t] + accepted_t[j:hi]
        arr = np.asarray(local)
        ok = True
        for k in range(arr.size):
            if arr[k] > t:
                break
            if np.searchsorted(arr, arr[k] + window_s, side="right") - k > budget:
                ok = False
                break
        if not ok:
            continue
        accepted_t.insert(j, t)
        keep.append(i)
    return [cands[i] for i in sorted(keep, key=lambda i: cands[i].t)]
