"""Onset and tempo metrics used to evaluate the auto-charter (no heavy imports)."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np

__all__ = ["OnsetScore", "onset_f1", "tempo_error"]


@dataclass(frozen=True)
class OnsetScore:
    """Precision / recall / F1 of an onset matching."""

    tp: int
    fp: int
    fn: int

    @property
    def precision(self) -> float:
        """``tp / (tp + fp)`` (1.0 when nothing was estimated)."""
        d = self.tp + self.fp
        return self.tp / d if d else 1.0

    @property
    def recall(self) -> float:
        """``tp / (tp + fn)`` (1.0 when there is no reference)."""
        d = self.tp + self.fn
        return self.tp / d if d else 1.0

    @property
    def f1(self) -> float:
        """Harmonic mean of precision and recall."""
        p, r = self.precision, self.recall
        return 2 * p * r / (p + r) if p + r > 0 else 0.0


def onset_f1(
    reference_s: Sequence[float] | np.ndarray,
    estimated_s: Sequence[float] | np.ndarray,
    tol_s: float = 0.05,
) -> OnsetScore:
    """Match estimated onsets to reference onsets one-to-one within ``±tol_s``.

    Duplicate times in either list are merged first (chord notes share one onset).  Matching is
    a greedy two-pointer sweep over sorted times, which is optimal for interval matching on a line
    when each estimate is paired with the earliest still-unmatched reference in its window.
    """
    ref = np.unique(np.round(np.asarray(reference_s, dtype=np.float64), 6))
    est = np.unique(np.round(np.asarray(estimated_s, dtype=np.float64), 6))
    i = j = tp = 0
    while i < ref.size and j < est.size:
        d = est[j] - ref[i]
        if abs(d) <= tol_s + 1e-9:
            tp += 1
            i += 1
            j += 1
        elif d < 0:
            j += 1
        else:
            i += 1
    return OnsetScore(tp=tp, fp=int(est.size - tp), fn=int(ref.size - tp))


def tempo_error(estimated_bpm: float, reference_bpm: float) -> tuple[float, bool]:
    """Return ``(relative_error, octave_ok)``.

    ``relative_error`` = ``|est - ref| / ref``; ``octave_ok`` is True when the estimate is within
    4 % of ``ref`` times 1/2, 1, 2, 1/3 or 3 (MIREX "accuracy 2").
    """
    rel = abs(estimated_bpm - reference_bpm) / reference_bpm
    ok = any(
        abs(estimated_bpm - reference_bpm * k) / (reference_bpm * k) <= 0.04
        for k in (0.5, 1.0, 2.0, 1 / 3, 3.0)
    )
    return rel, ok
