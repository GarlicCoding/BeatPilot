"""Per-onset spectral features used for salience, lane assignment and hold detection.

For each onset frame we look at the *positive log-spectral difference* around the peak - i.e. what
became louder at that instant - rather than the whole spectrum, so sustained pads or reverb tails
do not blur the description of the new event.

Features:

* ``pitch``: frequency (in semitones) of the strongest newly-appearing partial between
  ``pitch_band`` limits, refined by parabolic interpolation - a cheap dominant-pitch estimate used
  to map events to lanes (low -> left).
* ``brightness``: centroid of the positive difference on a log-frequency (semitone) axis.
* ``tonal_ratio``: share of the onset's flux that falls in the "melodic" band (default
  180-5000 Hz).  Kicks (< 150 Hz) and noise hi-hats (> 5 kHz) score low.
* ``sustain_s``: how long the energy of the event's own spectral bins stays above a fraction of
  its attack level - long values indicate held notes (pads, strings, vocals).
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from scipy.ndimage import uniform_filter1d

from .audio import Spectrogram

__all__ = ["OnsetFeatures", "onset_features"]


@dataclass
class OnsetFeatures:
    """Feature arrays aligned with the onset list (one entry per onset)."""

    pitch: np.ndarray
    """Dominant attack partial in semitones above 27.5 Hz (A0); 0 if undetermined."""
    brightness: np.ndarray
    """Log-frequency centroid of the attack, in semitones above 27.5 Hz."""
    tonal_ratio: np.ndarray
    """Fraction (0..1) of attack flux inside the melodic band."""
    sustain_s: np.ndarray
    """Sustain duration in seconds (0 for percussive events)."""


def onset_features(
    spec: Spectrogram,
    onset_frames: np.ndarray,
    next_onset_frames: np.ndarray | None = None,
    tonal_band: tuple[float, float] = (180.0, 5000.0),
    pitch_band: tuple[float, float] = (60.0, 2000.0),
    log_gamma: float = 100.0,
    n_track_bins: int = 6,
    sustain_ratio: float = 0.35,
    max_sustain_s: float = 4.0,
) -> OnsetFeatures:
    """Compute :class:`OnsetFeatures` for each onset frame.

    Args:
        spec: magnitude spectrogram the onsets were detected on.
        onset_frames: integer frame index of each onset.
        next_onset_frames: unused for the measurement itself (kept for API symmetry); sustain is
            measured independently of later onsets because a held pad continues under them.
        tonal_band: ``(lo, hi)`` Hz of the melodic band.
        pitch_band: ``(lo, hi)`` Hz searched for the dominant partial.
        log_gamma: log compression constant (same as the onset detector).
        n_track_bins: number of strongest attack bins whose energy is tracked for sustain.
        sustain_ratio: sustain ends when tracked energy falls below this fraction of the
            attack energy.
        max_sustain_s: cap on the measured sustain.
    """
    del next_onset_frames
    frames = np.asarray(onset_frames, dtype=int)
    n = frames.size
    freqs = spec.freqs
    valid = freqs > 20.0
    semis = np.zeros_like(freqs)
    semis[valid] = 12.0 * np.log2(freqs[valid] / 27.5)
    tonal = (freqs >= tonal_band[0]) & (freqs <= tonal_band[1])
    pband = np.flatnonzero((freqs >= pitch_band[0]) & (freqs <= pitch_band[1]))
    mag = spec.mag
    n_frames = spec.n_frames
    log_mag_cache: dict[int, np.ndarray] = {}

    def logm(i: int) -> np.ndarray:
        i = int(np.clip(i, 0, n_frames - 1))
        if i not in log_mag_cache:
            log_mag_cache[i] = np.log1p(log_gamma * mag[i])
        return log_mag_cache[i]

    pitch = np.zeros(n)
    brightness = np.zeros(n)
    tonal_ratio = np.zeros(n)
    sustain = np.zeros(n)
    max_frames = int(max_sustain_s * spec.frame_rate)
    smooth = max(1, int(round(0.02 * spec.frame_rate)))
    for j, f in enumerate(frames):
        # attack = after-peak spectrum vs. a few frames before
        after = np.maximum(logm(f + 1), logm(f + 2))
        before = logm(f - 3)
        d = np.maximum(after - before, 0.0)
        d[~valid] = 0.0
        tot = float(d.sum())
        if tot <= 1e-9:
            continue
        brightness[j] = float((d * semis).sum() / tot)
        if pband.size >= 3:
            k = int(pband[int(np.argmax(d[pband]))])
            kf = float(k)
            if 0 < k < d.size - 1:
                a, b, c = d[k - 1], d[k], d[k + 1]
                den = a - 2 * b + c
                if den < 0:
                    kf = k + float(np.clip(0.5 * (a - c) / den, -0.5, 0.5))
            hz = kf * spec.sr / spec.n_fft
            pitch[j] = 12.0 * np.log2(hz / 27.5) if hz > 20 and d[k] > 0 else brightness[j]
        tonal_ratio[j] = float(d[tonal].sum() / tot)
        # sustain: per-bin duration above ``sustain_ratio`` of its own attack peak, for the
        # strongest newly-appearing bins; the longest one wins.  Tracking bins separately (not
        # their sum) lets a quieter sustained layer - a pad or string an octave below a decaying
        # pluck - register as a hold instead of being masked by the pluck's fast decay.
        bins = np.argsort(d)[-n_track_bins:]
        bins = bins[d[bins] >= 0.5 * float(d[bins].max())]
        seg = mag[f : min(n_frames, f + max_frames)][:, bins]
        if seg.shape[0] < 3:
            continue
        seg = uniform_filter1d(seg, size=smooth, axis=0, mode="nearest")
        a_end = min(seg.shape[0], int(0.04 * spec.frame_rate) + 1)
        best = 0
        for col in seg.T:
            peak_i = int(np.argmax(col[:a_end]))
            ref = float(col[peak_i])
            if ref <= 0:
                continue
            below = np.flatnonzero(col[peak_i:] < sustain_ratio * ref)
            best = max(best, peak_i + (int(below[0]) if below.size else col.size - peak_i))
        sustain[j] = best / spec.frame_rate
    return OnsetFeatures(
        pitch=pitch, brightness=brightness, tonal_ratio=tonal_ratio, sustain_s=sustain
    )
