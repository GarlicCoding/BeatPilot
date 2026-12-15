"""End-to-end auto-charting: WAV -> SPEC §2 chart.

Pipeline::

    audio --STFT--> |X| --+--> full-band + 2x bass-band flux --> tempo (ACF) + beat phase
                          |                            (bass ACF checks the tempo octave)
                          +--> HPSS harmonic part --> mid-band flux --> note onsets
                                                     (fallback: full-band onsets)
    onsets --features--> pitch, sustain --quantise(level grid)--> thin(level density)
           --lanes(anti-jack, hand alternation, holds, chords)--> notes --validate--> Chart
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

import numpy as np

from ..chart import Chart, Note, validate_chart
from .audio import Spectrogram, hpss_harmonic, load_wav, stft
from .features import OnsetFeatures, onset_features
from .lanes import assign_lanes
from .levels import LevelProfile, level_profile
from .onset import OnsetParams, OnsetResult, band_envelope, detect_onsets_spec
from .quantize import Candidate, quantize, thin_density
from .tempo import TempoEstimate, estimate_tempo_and_phase

__all__ = [
    "CharterConfig",
    "Analysis",
    "analyze",
    "chart_from_analysis",
    "auto_chart",
    "auto_chart_signal",
    "slugify",
]

#: Onset settings for the percussive/full-band envelope (tempo, fallback onsets).
FULL_ONSETS = OnsetParams()
#: Onset settings for pitched note onsets on the HPSS harmonic spectrogram.
MELODIC_ONSETS = OnsetParams(log_gamma=1.0, fmin_hz=250.0, fmax_hz=1500.0, delta=0.06)


@dataclass(frozen=True)
class CharterConfig:
    """User-facing options of the auto-charter."""

    level: int = 6
    source: str = "auto"
    """``"melodic"`` (pitched onsets via HPSS), ``"full"`` (every onset incl. drums) or ``"auto"``
    (melodic unless the harmonic part holds less than ``min_melodic_energy`` of the signal energy
    or yields fewer than ``min_melodic_rate`` onsets/s)."""
    quantize: bool = True
    min_melodic_rate: float = 0.4
    min_melodic_energy: float = 0.01
    """Minimum share of total spectral energy in the HPSS-harmonic melodic band for ``"auto"`` to
    pick melodic onsets (drum-only audio measures ~0.0, pitched music 0.1-0.3)."""
    full_params: OnsetParams = FULL_ONSETS
    melodic_params: OnsetParams = MELODIC_ONSETS
    bpm_hint: float | None = None
    """If given, skip tempo estimation's octave choice and use this BPM (phase still estimated)."""


@dataclass
class Analysis:
    """Level-independent analysis of one recording (reusable for several levels)."""

    sr: int
    length_s: float
    tempo: TempoEstimate
    full: OnsetResult
    notes_src: OnsetResult
    source: str
    features: OnsetFeatures
    extras: dict[str, Any] = field(default_factory=dict)


def slugify(text: str) -> str:
    """Make a SPEC-compatible chart id (``^[a-z0-9][a-z0-9_-]*$``)."""
    s = re.sub(r"[^a-z0-9_-]+", "-", text.lower()).strip("-_")
    return s if s and s[0].isalnum() else f"chart-{s}".rstrip("-")


def analyze(x: np.ndarray, sr: int, config: CharterConfig = CharterConfig()) -> Analysis:
    """Run onset detection, tempo/phase estimation and per-onset feature extraction."""
    x = np.asarray(x, dtype=np.float32)
    spec: Spectrogram = stft(x, sr)
    full = detect_onsets_spec(spec, config.full_params)
    # Bass-weighted envelope for tempo *and* phase: kicks/bass mark the beat, whereas a dense
    # 16th-note hi-hat grid makes the full-band ACF almost equally high at every k/4-beat lag
    # (that produced 4/5- and 2/3-tempo errors on breakbeat / drum'n'bass material).
    beat_env = full.envelope + 2.0 * band_envelope(spec, 20.0, 200.0, config.full_params)
    # Near-linear (log_gamma=1) bass flux for the octave check: strong log compression would let
    # faint hi-hat leakage below 200 Hz look like kicks on every half beat.
    bass_env = band_envelope(spec, 20.0, 200.0, replace(config.full_params, log_gamma=1.0))
    if config.bpm_hint:
        hint = float(config.bpm_hint)
        tempo = estimate_tempo_and_phase(
            beat_env,
            full.frame_rate,
            full.times,
            phase_env=beat_env,
            octave_env=bass_env,
            bpm_min=hint / 1.02,
            bpm_max=hint * 1.02,
            prior_bpm=hint,
            fold_lo=hint / 1.5,
            fold_hi=hint * 1.5,
        )
    else:
        tempo = estimate_tempo_and_phase(
            beat_env, full.frame_rate, full.times, phase_env=beat_env, octave_env=bass_env
        )

    length_s = len(x) / sr
    source = config.source
    harm: Spectrogram | None = None
    melodic: OnsetResult | None = None
    extras: dict[str, Any] = {}
    if source in ("melodic", "auto"):
        harm = hpss_harmonic(spec)
        melodic = detect_onsets_spec(harm, config.melodic_params)
        # The melodic envelope is normalised to its own maximum, so on drum-only audio it would
        # turn tiny HPSS leakage into "notes"; gate on the absolute harmonic energy share.
        mp = config.melodic_params
        band = (spec.freqs >= mp.fmin_hz) & (spec.freqs <= mp.fmax_hz)
        total = float(np.sum(np.square(spec.mag, dtype=np.float64)))
        share = (
            float(np.sum(np.square(harm.mag[:, band], dtype=np.float64))) / total
            if total > 0
            else 0.0
        )
        rate = melodic.times.size / max(length_s, 1e-6)
        extras.update(melodic_energy_share=share, melodic_rate=rate)
        if source == "auto":
            ok = rate >= config.min_melodic_rate and share >= config.min_melodic_energy
            source = "melodic" if ok else "full"
    elif source != "full":
        raise ValueError(f"unknown source {config.source!r}")
    if source == "melodic" and melodic is not None and harm is not None:
        notes_src, feat_spec = melodic, harm
    else:
        notes_src, feat_spec = full, spec
    feats = onset_features(feat_spec, notes_src.frames)
    return Analysis(
        sr=sr,
        length_s=length_s,
        tempo=tempo,
        full=full,
        notes_src=notes_src,
        source=source,
        features=feats,
        extras=extras,
    )


def _candidates(an: Analysis, prof: LevelProfile, do_quantize: bool) -> list[Candidate]:
    src = an.notes_src
    return quantize(
        src.times,
        src.strengths,
        an.features.pitch,
        an.features.sustain_s,
        an.tempo.bpm,
        an.tempo.offset_s,
        prof.subdiv,
        enabled=do_quantize,
    )


def chart_from_analysis(
    an: Analysis,
    level: int,
    chart_id: str = "auto-chart",
    title: str = "Auto Chart",
    artist: str = "Unknown",
    audio_src: str | None = None,
    do_quantize: bool = True,
) -> Chart:
    """Build a validated :class:`~beatpilot.chart.Chart` for ``level`` from an analysis."""
    prof = level_profile(level)
    beat_s = an.tempo.beat_s
    cands = _candidates(an, prof, do_quantize)
    cands = thin_density(cands, min_gap_s=prof.min_gap_beats * beat_s, max_nps=prof.max_nps)
    notes: list[Note] = assign_lanes(cands, an.tempo.bpm, prof)
    if not notes:
        # Silence or no detectable onsets: fall back to one note per bar so the chart is valid.
        bar = 4 * beat_s
        ts = np.arange(an.tempo.offset_s + bar, max(an.length_s - 0.5, bar + 0.01), bar)
        notes = [Note(t=int(round(t * 1000)), lane=i % 4) for i, t in enumerate(ts)] or [
            Note(t=1000, lane=0)
        ]
    length_ms = int(np.ceil(max(an.length_s * 1000.0, max(n.t + n.dur for n in notes) + 500)))
    bpm = an.tempo.bpm
    audio: dict[str, Any] = (
        {"type": "file", "src": audio_src}
        if audio_src
        else {"type": "file", "src": f"{chart_id}.wav"}
    )
    meta = {
        "id": slugify(chart_id),
        "title": title or "Auto Chart",
        "artist": artist or "Unknown",
        "bpm": int(bpm) if float(bpm).is_integer() else float(bpm),
        "offsetMs": int(round(an.tempo.offset_s * 1000)),
        "level": prof.level,
        "lengthMs": length_ms,
        "audio": audio,
    }
    doc = {"version": 1, "meta": meta, "notes": [n.to_dict() for n in notes]}
    return validate_chart(doc)


def auto_chart_signal(
    x: np.ndarray, sr: int, level: int = 6, config: CharterConfig | None = None, **meta: Any
) -> Chart:
    """Auto-chart an in-memory mono signal. ``meta`` is passed to :func:`chart_from_analysis`."""
    cfg = replace(config or CharterConfig(), level=level)
    an = analyze(x, sr, cfg)
    return chart_from_analysis(an, level, do_quantize=cfg.quantize, **meta)


def auto_chart(
    wav_path: str | Path, level: int = 6, config: CharterConfig | None = None, **meta: Any
) -> Chart:
    """Auto-chart a WAV file (SPEC §2 :class:`~beatpilot.chart.Chart`).

    Args:
        wav_path: path to a PCM/float WAV file (mono or multi-channel, any sample rate).
        level: difficulty 1..10 (grid resolution, density, holds and chords scale with it).
        config: optional :class:`CharterConfig`.
        **meta: overrides for ``chart_id``, ``title``, ``artist``, ``audio_src``.
    """
    p = Path(wav_path)
    x, sr = load_wav(p)
    meta.setdefault("chart_id", slugify(p.stem))
    meta.setdefault("title", p.stem.replace("_", " ").replace("-", " ").title())
    meta.setdefault("audio_src", p.name)
    return auto_chart_signal(x, sr, level=level, config=config, **meta)
