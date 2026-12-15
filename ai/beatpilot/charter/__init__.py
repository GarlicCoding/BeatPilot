"""P8 auto-charter: turn any WAV into a playable BeatPilot chart (SPEC §2).

Quick use::

    from beatpilot.charter import auto_chart
    chart = auto_chart("song.wav", level=6)

CLI::

    python -m beatpilot.charter song.wav -o charts/song.json --level 6

Sub-modules: :mod:`.audio` (WAV I/O, STFT, HPSS), :mod:`.onset` (spectral flux + peak picking),
:mod:`.tempo` (ACF tempo, octave correction, beat phase), :mod:`.features` (pitch, sustain),
:mod:`.quantize` (grid snapping, density thinning), :mod:`.lanes` (lane/hold/chord assignment),
:mod:`.levels` (difficulty profiles), :mod:`.core` (pipeline),
:mod:`.metrics` (onset F1, tempo error),
:mod:`.evaluate` (synth -> re-chart benchmark, ``python -m beatpilot.charter.evaluate``).
"""

from .core import (
    Analysis,
    CharterConfig,
    analyze,
    auto_chart,
    auto_chart_signal,
    chart_from_analysis,
)
from .levels import LevelProfile, level_profile
from .metrics import OnsetScore, onset_f1, tempo_error
from .onset import OnsetParams, OnsetResult, detect_onsets
from .tempo import TempoEstimate, estimate_tempo

__all__ = [
    "Analysis",
    "CharterConfig",
    "LevelProfile",
    "OnsetParams",
    "OnsetResult",
    "OnsetScore",
    "TempoEstimate",
    "analyze",
    "auto_chart",
    "auto_chart_signal",
    "chart_from_analysis",
    "detect_onsets",
    "estimate_tempo",
    "level_profile",
    "onset_f1",
    "tempo_error",
]
