"""Tempo and beat-phase estimation from an onset-strength envelope.

* **Tempo**: autocorrelation of the (mean-removed) onset envelope over lags corresponding to
  ``bpm_min..bpm_max``.  Each lag is scored with a harmonic-sum of the ACF at ``1x`` and ``2x``
  the lag (a true beat period also correlates at two beats) times a log-normal tempo prior.
* **Metrical errors**: the winning period ``P`` is first compared with ``2P/3``, ``3P/2``,
  ``3P/4`` and ``4P/3`` - one of them replaces ``P`` only if its direct ACF peak is clearly higher.
  Then octave alternatives ``P/2`` and ``2P`` replace the winner if their ACF evidence is comparable
  and the prior prefers them, after which the tempo is folded into ``[fold_lo, fold_hi)``.
* **Phase**: comb-filter search over all phase offsets of the beat grid, then a least-squares
  refit of period and offset to onsets lying close to beat / half-beat positions.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

__all__ = [
    "TempoEstimate",
    "autocorrelation",
    "estimate_tempo",
    "estimate_beat_phase",
    "refine_grid",
    "tidy_bpm",
    "estimate_tempo_and_phase",
]


@dataclass(frozen=True)
class TempoEstimate:
    """Result of tempo + phase estimation."""

    bpm: float
    """Beats per minute."""
    offset_s: float
    """Time (s) of the first beat at or after 0 (``0 <= offset_s < 60/bpm``)."""
    confidence: float
    """Peak-to-mean ratio of the autocorrelation score at the chosen lag (>= 0)."""

    @property
    def beat_s(self) -> float:
        """Beat period in seconds."""
        return 60.0 / self.bpm


def autocorrelation(env: np.ndarray, max_lag: int) -> np.ndarray:
    """Unbiased-normalised autocorrelation of ``env`` (mean removed) for lags ``0..max_lag``."""
    x = np.asarray(env, dtype=np.float64)
    x = x - x.mean()
    n = x.size
    if n == 0:
        return np.zeros(max_lag + 1)
    nfft = 1 << int(np.ceil(np.log2(2 * n)))
    f = np.fft.rfft(x, nfft)
    ac = np.fft.irfft(f * np.conj(f), nfft)[: max_lag + 1]
    ac = ac / np.maximum(n - np.arange(max_lag + 1), 1)  # unbiased
    if ac[0] > 0:
        ac = ac / ac[0]
    return ac


def _interp(ac: np.ndarray, lag: float) -> float:
    if lag < 0 or lag > ac.size - 1:
        return 0.0
    i = int(np.floor(lag))
    if i >= ac.size - 1:
        return float(ac[-1])
    frac = lag - i
    return float((1 - frac) * ac[i] + frac * ac[i + 1])


def _local_peak(ac: np.ndarray, lag: float, radius: int = 2) -> float:
    lo, hi = int(np.floor(lag)) - radius, int(np.ceil(lag)) + radius
    lo, hi = max(lo, 0), min(hi, ac.size - 1)
    return float(ac[lo : hi + 1].max()) if hi >= lo else 0.0


def estimate_tempo(
    env: np.ndarray,
    frame_rate: float,
    bpm_min: float = 60.0,
    bpm_max: float = 200.0,
    prior_bpm: float = 140.0,
    prior_sigma_oct: float = 1.0,
    fold_lo: float = 75.0,
    fold_hi: float = 185.0,
    octave_env: np.ndarray | None = None,
) -> tuple[float, float]:
    """Estimate the tempo of an onset envelope.

    Args:
        env: onset-strength envelope.
        frame_rate: envelope frames per second.
        bpm_min, bpm_max: search range.
        prior_bpm, prior_sigma_oct: log-normal tempo prior (centre, width in octaves); the
            default centre of 140 BPM suits rhythm-game music (most songs 100-180 BPM).
        fold_lo, fold_hi: final tempo is folded by octaves into ``[fold_lo, fold_hi)``.
        octave_env: optional envelope of the beat-marking instruments (bass band / kicks).  When
            given, a tempo whose period shows weak periodicity in it (kicks only on every other
            "beat") is replaced by its slower octave, and a faster octave is accepted only if the
            bass also pulses at that rate.

    Returns ``(bpm, confidence)``; ``bpm`` is a float refined to sub-frame precision.
    """
    env = np.asarray(env, dtype=np.float64)
    lag_min = max(1, int(np.floor(60.0 * frame_rate / bpm_max)))
    lag_max = int(np.ceil(60.0 * frame_rate / bpm_min))
    if env.size < 2 * lag_min + 2:
        return prior_bpm, 0.0
    ac = autocorrelation(env, min(2 * lag_max + 4, env.size - 1))
    lags = np.arange(lag_min, min(lag_max, ac.size // 2 - 1) + 1)
    if lags.size == 0:
        return prior_bpm, 0.0

    def prior(lag: np.ndarray | float) -> np.ndarray | float:
        bpm = 60.0 * frame_rate / np.asarray(lag, dtype=np.float64)
        return np.exp(-0.5 * (np.log2(bpm / prior_bpm) / prior_sigma_oct) ** 2)

    def evidence(lag: float) -> float:
        """Harmonic-sum evidence: a beat period also correlates at two beats."""
        return _local_peak(ac, lag, 1) + 0.5 * _local_peak(ac, 2 * lag, 1)

    def metrical(lag: float) -> float:
        """Evidence plus a half-beat term, used only to compare *non-octave* candidates.

        Half of a 3/2-beat candidate is a dotted 8th - off the 8th-note grid - so this term
        separates ``P`` from ``3P/2`` (and ``2P/3``) where the 1x/2x harmonic sum ties.  It is not
        used for octave choices: it would always favour the slower octave of a plain pulse.
        """
        return evidence(lag) + 0.5 * max(0.0, _local_peak(ac, lag / 2, 1))

    raw = np.array([ac[lag] + 0.5 * _local_peak(ac, float(2 * lag), 1) for lag in lags])
    score = np.maximum(raw, 0.0) * prior(lags)
    best = int(lags[int(np.argmax(score))])
    conf = float(score.max() / (np.mean(np.maximum(score, 0)) + 1e-9)) if score.max() > 0 else 0.0

    period = float(best)
    # 1) Non-octave metrical confusions (2/3, 3/2, 3/4, 4/3).  With dense subdivisions the
    #    harmonic sum ties across these ratios and the prior alone would decide.  Switch when the
    #    alternative's direct ACF peak is clearly higher, or its metrical score (incl. the
    #    half-beat term) times the prior is higher.
    margin = 0.1
    for ratio in (2.0 / 3.0, 1.5, 0.75, 4.0 / 3.0):
        alt = period * ratio
        if not lag_min <= alt <= lags[-1]:
            continue
        cur_peak, alt_peak = _local_peak(ac, period, 1), _local_peak(ac, alt, 1)
        better_peak = alt_peak > cur_peak + margin and float(prior(alt)) > 0.5
        better_meter = (
            metrical(alt) * float(prior(alt)) > metrical(period) * float(prior(period))
            and alt_peak >= cur_peak - margin
        )
        if better_peak or better_meter:
            period = alt
    # 2) Octave correction (optionally checked against the bass envelope).
    bac: np.ndarray | None = None
    if (
        octave_env is not None
        and np.asarray(octave_env).size == env.size
        and np.ptp(octave_env) > 0
    ):
        bac = autocorrelation(np.asarray(octave_env, dtype=np.float64), ac.size - 1)
    base_ev = evidence(period)
    best_total = base_ev * float(prior(period))
    for ratio in (0.5, 2.0):
        alt = period * ratio
        if alt < 2 or 2 * alt >= ac.size - 1:
            continue
        ev = evidence(alt)
        total = ev * float(prior(alt))
        if ev >= 0.6 * base_ev and total > best_total:
            if (
                ratio < 1
                and bac is not None
                and _local_peak(bac, alt, 1) < 0.6 * _local_peak(bac, period, 1)
            ):
                continue  # the bass does not pulse at the faster rate
            period, best_total = alt, total
    if (
        bac is not None
        and 2 * period <= bac.size - 2
        and 60.0 * frame_rate / (2 * period) >= bpm_min / 1.5
    ):
        b1, b2 = _local_peak(bac, period, 1), _local_peak(bac, 2 * period, 1)
        if b2 > 0.2 and b1 < 0.5 * b2:  # kicks only on every other beat -> half tempo
            period *= 2

    # Sub-frame refinement: parabolic interpolation around the ACF peak near ``period``.
    i = int(round(period))
    lo, hi = max(1, i - 2), min(ac.size - 2, i + 2)
    i = lo + int(np.argmax(ac[lo : hi + 1]))
    a, b, c = ac[i - 1], ac[i], ac[i + 1]
    denom = a - 2 * b + c
    refined = i + (0.5 * (a - c) / denom if denom < 0 else 0.0)
    bpm = 60.0 * frame_rate / refined
    while bpm < fold_lo and bpm * 2 < bpm_max * 1.5:
        bpm *= 2
    while bpm >= fold_hi and bpm / 2 > bpm_min / 1.5:
        bpm /= 2
    return float(bpm), conf


def estimate_beat_phase(env: np.ndarray, frame_rate: float, bpm: float) -> float:
    """Return the beat offset (s, in ``[0, period)``) maximising the comb sum of ``env``.

    On-beat positions get weight 1, off-beat (half-beat) positions weight 0.25 so that a strong
    off-beat hi-hat does not pull the phase by half a beat.
    """
    env = np.asarray(env, dtype=np.float64)
    period = 60.0 * frame_rate / bpm
    if env.size == 0 or period <= 1:
        return 0.0
    n_phase = int(np.ceil(period))
    best_phase, best_score = 0.0, -np.inf
    for ph in np.arange(0.0, period, 0.5):
        beats = np.arange(ph, env.size - 1, period)
        offs = beats + period / 2
        offs = offs[offs < env.size - 1]
        s = env[np.round(beats).astype(int)].sum() + 0.25 * env[np.round(offs).astype(int)].sum()
        if s > best_score:
            best_score, best_phase = s, ph
    del n_phase
    return float(best_phase / frame_rate)


def refine_grid(
    onsets_s: np.ndarray,
    bpm: float,
    offset_s: float,
    subdiv: int = 2,
    tol_frac: float = 0.2,
    iterations: int = 3,
) -> tuple[float, float]:
    """Least-squares refit of ``(bpm, offset)`` to onsets close to the ``1/subdiv`` beat grid.

    An onset contributes when it lies within ``tol_frac`` of a grid step from its nearest grid
    point.  Requires at least 8 such onsets spanning ≥ 4 beats, otherwise the input is returned.
    """
    t = np.asarray(onsets_s, dtype=np.float64)
    for _ in range(iterations):
        step = 60.0 / bpm / subdiv
        k = np.round((t - offset_s) / step)
        err = t - (offset_s + k * step)
        m = np.abs(err) <= tol_frac * step
        if m.sum() < 8 or np.ptp(k[m]) < 4 * subdiv:
            break
        A = np.stack([np.ones(m.sum()), k[m]], axis=1)
        sol, *_ = np.linalg.lstsq(A, t[m], rcond=None)
        new_off, new_step = float(sol[0]), float(sol[1])
        if new_step <= 0 or abs(new_step / step - 1) > 0.05:
            break
        bpm, offset_s = 60.0 / (new_step * subdiv), new_off
    beat = 60.0 / bpm
    return float(bpm), float(offset_s % beat)


def tidy_bpm(bpm: float, tol: float = 0.12) -> float:
    """Snap to an integer BPM when within ``tol``, else round to 2 decimals."""
    r = round(bpm)
    return float(r) if abs(bpm - r) <= tol else round(float(bpm), 2)


def estimate_tempo_and_phase(
    env: np.ndarray,
    frame_rate: float,
    onsets_s: np.ndarray,
    phase_env: np.ndarray | None = None,
    octave_env: np.ndarray | None = None,
    **tempo_kwargs: float,
) -> TempoEstimate:
    """Full pipeline: ACF tempo -> comb phase -> least-squares grid refit -> tidy BPM.

    Args:
        env: onset-strength envelope used for the tempo ACF.
        frame_rate: envelope frames per second.
        onsets_s: detected onset times (s) used for the least-squares grid refit.
        phase_env: optional envelope for the phase search (e.g. emphasising the bass band, where
            kicks mark the beat); defaults to ``env``.
        octave_env: optional bass/kick envelope for octave correction (see :func:`estimate_tempo`).

    The BPM is snapped to a tidy value only when that does not increase the RMS grid residual by
    more than 2 ms; the offset is then re-fitted with the period fixed.
    """
    bpm, conf = estimate_tempo(env, frame_rate, octave_env=octave_env, **tempo_kwargs)
    offset = estimate_beat_phase(env if phase_env is None else phase_env, frame_rate, bpm)
    bpm, offset = refine_grid(onsets_s, bpm, offset)
    t = np.asarray(onsets_s, dtype=np.float64)

    def fit_offset(b: float, off: float) -> tuple[float, float]:
        """Best offset for fixed bpm ``b`` and RMS residual (s) of on-grid onsets."""
        step = 60.0 / b / 2
        for _ in range(2):
            err = t - (off + np.round((t - off) / step) * step)
            m = np.abs(err) <= 0.2 * step
            if not m.any():
                return off, np.inf
            off += float(np.mean(err[m]))
        err = t - (off + np.round((t - off) / step) * step)
        m = np.abs(err) <= 0.2 * step
        return off, float(np.sqrt(np.mean(err[m] ** 2))) if m.any() else np.inf

    if t.size:
        off_fit, rms_fit = fit_offset(bpm, offset)
        bpm_t = tidy_bpm(bpm)
        off_t, rms_t = fit_offset(bpm_t, offset)
        if bpm_t != bpm and rms_t <= rms_fit + 0.002:
            bpm, offset = bpm_t, off_t
        else:
            bpm, offset = round(bpm, 3), off_fit
    return TempoEstimate(bpm=float(bpm), offset_s=float(offset % (60.0 / bpm)), confidence=conf)
