"""Onset detection: log-compressed spectral flux + adaptive peak picking.

Pipeline (Dixon 2006 / Böck & Widmer 2013 "SuperFlux" style, numpy/scipy only):

1. ``L = log1p(gamma * |STFT|)`` — log compression makes quiet and loud events comparable.
2. Flux ``d[n] = sum_k max(0, L[n, k] - maxfilt_k(L[n - lag, k]))`` — half-wave rectified
   increase per bin; the frequency max-filter on the reference frame suppresses vibrato.
3. Adaptive peak picking: a frame is an onset when it is the local maximum in
   ``[-pre_max, +post_max]``, exceeds the local moving mean in ``[-pre_avg, +post_avg]`` by
   ``delta``, and is at least ``wait`` after the previous onset.  Peak positions are refined
   with parabolic interpolation to sub-frame precision.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace

import numpy as np
from scipy.ndimage import maximum_filter1d, uniform_filter1d

from .audio import Spectrogram, stft

__all__ = [
    "OnsetParams",
    "OnsetResult",
    "spectral_flux",
    "band_envelope",
    "pick_peaks",
    "detect_onsets",
    "detect_onsets_spec",
]


@dataclass(frozen=True)
class OnsetParams:
    """Tunable parameters of the onset detector (times in milliseconds)."""

    log_gamma: float = 100.0
    freq_max_filter: int = 3
    lag: int = 2
    pre_max_ms: float = 30.0
    post_max_ms: float = 30.0
    pre_avg_ms: float = 100.0
    post_avg_ms: float = 70.0
    delta: float = 0.06
    wait_ms: float = 30.0
    fmin_hz: float = 30.0
    fmax_hz: float = 16000.0
    #: empirical latency of the flux peak vs. the true onset, subtracted from reported times
    latency_ms: float = -3.0


@dataclass
class OnsetResult:
    """Detected onsets plus the intermediate onset-strength envelope."""

    times: np.ndarray
    """Onset times in seconds (sub-frame refined, latency-corrected)."""
    strengths: np.ndarray
    """Normalised envelope height at each onset, in ``[0, 1]``."""
    frames: np.ndarray
    """Integer frame index of each onset peak."""
    envelope: np.ndarray
    """Normalised onset-strength (flux) envelope, one value per frame, max 1."""
    frame_rate: float
    spec: Spectrogram | None = field(default=None, repr=False)


def spectral_flux(spec: Spectrogram, params: OnsetParams = OnsetParams()) -> np.ndarray:
    """Return the (un-normalised) log spectral-flux envelope, one value per frame."""
    freqs = spec.freqs
    band = (freqs >= params.fmin_hz) & (freqs <= params.fmax_hz)
    log_mag = np.log1p(params.log_gamma * spec.mag[:, band])
    lag = max(1, int(params.lag))
    ref = log_mag
    if params.freq_max_filter > 1:
        ref = maximum_filter1d(log_mag, size=int(params.freq_max_filter), axis=1)
    flux = np.zeros(spec.n_frames, dtype=np.float64)
    if spec.n_frames > lag:
        diff = log_mag[lag:] - ref[:-lag]
        np.maximum(diff, 0.0, out=diff)
        flux[lag:] = diff.sum(axis=1)
    return flux


def band_envelope(
    spec: Spectrogram, fmin_hz: float, fmax_hz: float, params: OnsetParams = OnsetParams()
) -> np.ndarray:
    """Spectral flux restricted to ``[fmin_hz, fmax_hz]``, normalised to max 1."""
    flux = spectral_flux(spec, replace(params, fmin_hz=fmin_hz, fmax_hz=fmax_hz))
    peak = float(flux.max()) if flux.size else 0.0
    return flux / peak if peak > 0 else flux


def _ms_to_frames(ms: float, frame_rate: float) -> int:
    return max(0, int(round(ms * 1e-3 * frame_rate)))


def pick_peaks(
    env: np.ndarray, frame_rate: float, params: OnsetParams = OnsetParams()
) -> tuple[np.ndarray, np.ndarray]:
    """Adaptive peak picking on a normalised envelope.

    Returns ``(frame_indices, refined_frame_positions)`` where the latter are float positions
    from parabolic interpolation around each peak.
    """
    env = np.asarray(env, dtype=np.float64)
    n = env.size
    if n == 0:
        return np.zeros(0, int), np.zeros(0)
    pre_max = _ms_to_frames(params.pre_max_ms, frame_rate)
    post_max = _ms_to_frames(params.post_max_ms, frame_rate)
    pre_avg = _ms_to_frames(params.pre_avg_ms, frame_rate)
    post_avg = _ms_to_frames(params.post_avg_ms, frame_rate)
    wait = _ms_to_frames(params.wait_ms, frame_rate)

    # asymmetric moving max/mean via shifted symmetric filters
    size_max = pre_max + post_max + 1
    mov_max = maximum_filter1d(
        env,
        size=size_max,
        origin=(pre_max - post_max) // 2 if size_max > 1 else 0,
        mode="constant",
        cval=0.0,
    )
    size_avg = pre_avg + post_avg + 1
    mov_avg = uniform_filter1d(
        env, size=size_avg, origin=(pre_avg - post_avg) // 2 if size_avg > 1 else 0, mode="nearest"
    )
    cand = np.flatnonzero((env >= mov_max) & (env >= mov_avg + params.delta) & (env > 0))

    peaks: list[int] = []
    last = -(10**9)
    for i in cand:
        if i - last > wait:
            peaks.append(int(i))
            last = int(i)
        elif env[i] > env[last]:
            # plateau / close peak: keep the stronger one
            peaks[-1] = int(i)
            last = int(i)
    idx = np.asarray(peaks, dtype=int)
    refined = idx.astype(np.float64)
    for j, i in enumerate(idx):
        if 0 < i < n - 1:
            a, b, c = env[i - 1], env[i], env[i + 1]
            denom = a - 2 * b + c
            if denom < 0:
                refined[j] = i + float(np.clip(0.5 * (a - c) / denom, -0.5, 0.5))
    return idx, refined


def detect_onsets_spec(spec: Spectrogram, params: OnsetParams = OnsetParams()) -> OnsetResult:
    """Detect onsets from a precomputed spectrogram."""
    flux = spectral_flux(spec, params)
    peak = float(flux.max()) if flux.size else 0.0
    env = flux / peak if peak > 0 else flux
    idx, refined = pick_peaks(env, spec.frame_rate, params)
    # The last half-window sees the zero padding after the file end: a sound cut off there
    # splatters energy into other bins and fakes an onset.  Ignore peaks in that region.
    tail = int(np.ceil(spec.n_fft / 2 / spec.hop))
    keep = idx < spec.n_frames - tail
    idx, refined = idx[keep], refined[keep]
    # With a centred ~23 ms window the flux peaks slightly *before* the true onset (the window
    # starts to see the attack early); ``latency_ms`` (negative = early) is calibrated on clicks.
    times = refined / spec.frame_rate - params.latency_ms * 1e-3
    times = np.maximum(times, 0.0)
    return OnsetResult(
        times=times,
        strengths=env[idx] if idx.size else np.zeros(0),
        frames=idx,
        envelope=env,
        frame_rate=spec.frame_rate,
        spec=spec,
    )


def detect_onsets(x: np.ndarray, sr: int, params: OnsetParams = OnsetParams()) -> OnsetResult:
    """Detect onsets in a mono signal sampled at ``sr`` Hz."""
    return detect_onsets_spec(stft(x, sr), params)
