"""Tests for P8: the DSP auto-charter (WAV -> playable SPEC §2 chart)."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest
from scipy.io import wavfile

from beatpilot.chart import ChartError, Note, load_chart, validate_chart
from beatpilot.charter import (
    CharterConfig,
    analyze,
    auto_chart,
    auto_chart_signal,
    chart_from_analysis,
    detect_onsets,
    estimate_tempo,
    level_profile,
    onset_f1,
)
from beatpilot.charter.__main__ import main as cli_main
from beatpilot.charter.audio import hpss_harmonic, load_wav, stft, to_mono_float
from beatpilot.charter.evaluate import EvalRow, evaluate_chart, format_markdown, tempo_error
from beatpilot.charter.lanes import assign_lanes, hand, preferred_lanes
from beatpilot.charter.onset import OnsetParams, band_envelope, pick_peaks
from beatpilot.charter.quantize import Candidate, metric_weight, quantize, thin_density
from beatpilot.charter.tempo import estimate_tempo_and_phase, refine_grid, tidy_bpm
from beatpilot.chartgen import generate_chart
from beatpilot.rules import RULES
from beatpilot.songgen import render_song

SR = 22050


# ---------------------------------------------------------------------------------------------
# synthetic signals
# ---------------------------------------------------------------------------------------------


def _place(
    total: int,
    times_s: np.ndarray,
    sample: np.ndarray,
    gain: float | np.ndarray = 1.0,
    sr: int = SR,
) -> np.ndarray:
    out = np.zeros(total)
    gains = np.broadcast_to(np.asarray(gain, dtype=float), np.shape(times_s))
    for t, g in zip(times_s, gains, strict=False):
        i = int(round(t * sr))
        if i >= total:
            continue
        n = min(sample.size, total - i)
        out[i : i + n] += g * sample[:n]
    return out


def _click(sr: int = SR, ms: float = 20.0, seed: int = 0) -> np.ndarray:
    n = int(sr * ms / 1000)
    rng = np.random.default_rng(seed)
    return rng.standard_normal(n) * np.exp(-np.arange(n) / (n / 6))


def _tone(hz: float, sr: int = SR, s: float = 0.25) -> np.ndarray:
    n = int(sr * s)
    t = np.arange(n) / sr
    env = np.minimum(1.0, np.arange(n) / (0.003 * sr)) * np.exp(-t / (s / 3))
    env *= np.minimum(1.0, (n - np.arange(n)) / (0.03 * sr))  # smooth release, no end click
    return (np.sin(2 * np.pi * hz * t) + 0.3 * np.sin(4 * np.pi * hz * t)) * env


def _hat(sr: int = SR, ms: float = 15.0, seed: int = 3) -> np.ndarray:
    """High-passed noise burst (first difference twice) - little energy below a few kHz."""
    n = int(sr * ms / 1000) + 2
    rng = np.random.default_rng(seed)
    noise = np.diff(rng.standard_normal(n), 2)
    return noise * np.exp(-np.arange(noise.size) / (noise.size / 6)) / 2


def _kick(sr: int = SR) -> np.ndarray:
    n = int(0.15 * sr)
    t = np.arange(n) / sr
    f = 50 + 100 * np.exp(-t / 0.02)
    return np.sin(2 * np.pi * np.cumsum(f) / sr) * np.exp(-t / 0.05)


def click_track(times_s: np.ndarray, length_s: float, sr: int = SR) -> np.ndarray:
    x = _place(int(length_s * sr), times_s, _click(sr), sr=sr)
    return (0.8 * x / np.abs(x).max()).astype(np.float32)


def drum_song(
    bpm: float, length_s: float, sixteenth_hats: bool, sr: int = SR, melody: bool = True
) -> tuple[np.ndarray, np.ndarray]:
    """Kick on every beat, hats on 8ths or 16ths, optional melody on 8ths; returns (x, note_t)."""
    beat = 60.0 / bpm
    total = int(length_s * sr)
    beats = np.arange(0.5, length_s - 0.5, beat)
    x = 0.9 * _place(total, beats, _kick(sr), sr=sr)
    if sixteenth_hats:
        hats = np.arange(0.5, length_s - 0.5, beat / 4)
        acc = np.where(np.arange(hats.size) % 2 == 1, 0.5, 0.25)
    else:
        hats = beats + beat / 2
        acc = np.full(hats.size, 0.4)
    x += _place(total, hats, _hat(sr), acc, sr=sr)
    notes = np.zeros(0)
    if melody:
        rng = np.random.default_rng(5)
        grid = np.arange(0.5, length_s - 1.0, beat / 2)
        notes = grid[rng.random(grid.size) < 0.6]
        scale = 220.0 * 2 ** (np.array([0, 3, 5, 7, 10, 12]) / 12)
        for t in notes:
            x += 0.35 * _place(total, np.array([t]), _tone(float(rng.choice(scale)), sr), sr=sr)
    return (0.9 * x / np.abs(x).max()).astype(np.float32), notes


def _check_spec(chart_doc: dict) -> None:
    """Independent SPEC §2 checks on a chart dict (in addition to validate_chart)."""
    notes = chart_doc["notes"]
    keys = [(n["t"], n["lane"]) for n in notes]
    assert keys == sorted(keys)
    assert len(set(keys)) == len(keys)
    last_end: dict[int, int] = {}
    for n in notes:
        assert isinstance(n["t"], int) and n["t"] >= 0
        assert 0 <= n["lane"] < RULES.lanes
        if n["type"] == "hold":
            assert n["dur"] >= RULES.min_hold_dur
        if n["lane"] in last_end:
            assert n["t"] > last_end[n["lane"]] + RULES.lane_gap_ms
        last_end[n["lane"]] = n["t"] + n.get("dur", 0)
    assert chart_doc["meta"]["lengthMs"] >= max(n["t"] + n.get("dur", 0) for n in notes)


# ---------------------------------------------------------------------------------------------
# evaluation metric
# ---------------------------------------------------------------------------------------------


def test_onset_f1_perfect_and_empty() -> None:
    ref = [1.0, 2.0, 3.0]
    s = onset_f1(ref, ref)
    assert (s.tp, s.fp, s.fn) == (3, 0, 0) and s.f1 == 1.0
    s = onset_f1(ref, [])
    assert s.recall == 0.0 and s.precision == 1.0 and s.f1 == 0.0
    assert onset_f1([], []).f1 == 1.0


def test_onset_f1_tolerance_and_one_to_one() -> None:
    ref = [1.0, 2.0]
    assert onset_f1(ref, [1.049, 2.051]).tp == 1
    # two estimates near one reference: only one may match
    s = onset_f1([1.0], [0.98, 1.02])
    assert (s.tp, s.fp, s.fn) == (1, 1, 0)
    # duplicates (chord notes) are merged
    assert onset_f1([1.0, 1.0, 2.0], [1.0, 2.0]).fn == 0
    s = onset_f1([1.0, 2.0, 3.0, 4.0], [1.01, 2.2, 3.0])
    assert (s.tp, s.fp, s.fn) == (2, 1, 2)
    assert s.precision == pytest.approx(2 / 3) and s.recall == pytest.approx(0.5)
    assert s.f1 == pytest.approx(2 * (2 / 3) * 0.5 / (2 / 3 + 0.5))


def test_tempo_error_octaves() -> None:
    assert tempo_error(120, 120) == (0.0, True)
    rel, ok = tempo_error(60, 120)
    assert rel == pytest.approx(0.5) and ok
    assert tempo_error(240, 120)[1]
    assert not tempo_error(96, 120)[1]  # 4/5 is a real error


# ---------------------------------------------------------------------------------------------
# audio front end
# ---------------------------------------------------------------------------------------------


def test_to_mono_float_formats() -> None:
    i16 = np.array([[16384, -16384], [32767, 32767]], dtype=np.int16)
    m = to_mono_float(i16)
    assert m.dtype == np.float32 and m.shape == (2,)
    assert m[0] == pytest.approx(0.0) and m[1] == pytest.approx(32767 / 32768)
    u8 = np.array([128, 255, 0], dtype=np.uint8)
    assert to_mono_float(u8) == pytest.approx([0.0, 127 / 128, -1.0])
    assert to_mono_float(np.array([0.5], dtype=np.float64)).dtype == np.float32
    with pytest.raises(ValueError):
        to_mono_float(np.zeros((2, 2, 2)))


def test_stft_frame_centering() -> None:
    x = np.zeros(SR, dtype=np.float32)
    x[SR // 2] = 1.0  # impulse at 0.5 s
    spec = stft(x, SR)
    energy = spec.mag.sum(axis=1)
    assert spec.times[int(np.argmax(energy))] == pytest.approx(0.5, abs=spec.hop / SR)
    assert spec.mag.shape[1] == spec.n_fft // 2 + 1
    with pytest.raises(ValueError):
        stft(x, SR, n_fft=-1)


def test_hpss_keeps_tone_removes_click() -> None:
    total = 2 * SR
    tone = 0.5 * np.sin(2 * np.pi * 440 * np.arange(total) / SR)
    clicks = _place(total, np.array([0.5, 1.0, 1.5]), _click(), sr=SR)
    spec = stft((tone + clicks).astype(np.float32), SR)
    harm = hpss_harmonic(spec)
    k440 = int(round(440 * spec.n_fft / SR))
    k3k = int(round(3000 * spec.n_fft / SR))
    f_click = int(round(1.0 * spec.frame_rate))
    assert harm.mag[f_click, k440] > 0.8 * spec.mag[f_click, k440]
    assert harm.mag[f_click, k3k] < 0.3 * spec.mag[f_click, k3k]


# ---------------------------------------------------------------------------------------------
# onset detection
# ---------------------------------------------------------------------------------------------


def test_click_onsets_are_precise() -> None:
    rng = np.random.default_rng(1)
    times = np.cumsum(rng.uniform(0.15, 0.6, 30)) + 0.3
    x = click_track(times, float(times[-1] + 1.0))
    res = detect_onsets(x, SR)
    s = onset_f1(times, res.times, 0.02)
    assert s.f1 == 1.0
    err = [np.min(np.abs(res.times - t)) for t in times]
    assert float(np.max(err)) < 0.01
    assert res.strengths.min() > 0 and res.strengths.max() <= 1.0
    assert res.envelope.max() == pytest.approx(1.0)


def test_tone_onsets_and_dynamics() -> None:
    times = np.arange(0.5, 6.0, 0.37)
    total = int(6.5 * SR)
    gains = np.where(np.arange(times.size) % 2 == 0, 1.0, 0.15)  # quiet notes must survive
    freqs = 220 * 2 ** (np.arange(times.size) % 7 / 12)
    x = np.zeros(total)
    for t, g, f in zip(times, gains, freqs, strict=False):
        x += _place(total, np.array([t]), _tone(float(f)), g)
    res = detect_onsets(x.astype(np.float32), SR)
    assert onset_f1(times, res.times, 0.03).f1 == 1.0


def test_silence_and_short_inputs() -> None:
    res = detect_onsets(np.zeros(SR, dtype=np.float32), SR)
    assert res.times.size == 0
    assert detect_onsets(np.zeros(10, dtype=np.float32), SR).times.size == 0
    idx, ref = pick_peaks(np.zeros(0), 200.0)
    assert idx.size == 0 and ref.size == 0


def test_pick_peaks_wait_and_refinement() -> None:
    env = np.zeros(100)
    env[[20, 22, 60]] = [0.5, 1.0, 0.8]
    env[61] = 0.8  # plateau: refined position lies between 60 and 61
    idx, ref = pick_peaks(env, 200.0, OnsetParams(wait_ms=30.0, delta=0.05))
    assert list(idx) == [22, 60] or list(idx) == [22, 61]
    assert 60.0 <= ref[1] <= 61.0


def test_band_envelope_isolates_bass() -> None:
    total = 3 * SR
    kicks = _place(total, np.array([0.5, 1.5]), _kick(), sr=SR)
    hats = _place(total, np.array([1.0, 2.0]), _hat(), 0.3, sr=SR)
    spec = stft((kicks + hats).astype(np.float32), SR)
    bass = band_envelope(spec, 20.0, 200.0)
    fr = spec.frame_rate
    win = lambda t: bass[int((t - 0.03) * fr) : int((t + 0.03) * fr)].max()  # noqa: E731
    assert win(0.5) > 0.9 and win(1.5) > 0.9
    assert win(1.0) < 0.6 * win(0.5) and win(2.0) < 0.6 * win(1.5)


def test_sustain_detects_pad_under_pluck() -> None:
    """A quiet pad an octave below a fast-decaying pluck must register as a long sustain."""
    from beatpilot.charter.features import onset_features

    total = 4 * SR
    t = np.arange(total) / SR
    pluck = np.zeros(total)
    for t0 in (0.5, 2.5):
        seg = t >= t0
        tt = t[seg] - t0
        pluck[seg] += np.sin(2 * np.pi * 440 * tt) * np.exp(-9 * tt) * (1 - np.exp(-400 * tt))
    pad = np.zeros(total)
    i0, i1 = int(0.5 * SR), int(1.7 * SR)  # 1.2 s pad on the first note only
    ramp = np.minimum(1.0, np.minimum(np.arange(i1 - i0), np.arange(i1 - i0)[::-1]) / (0.03 * SR))
    pad[i0:i1] = 0.4 * np.sin(2 * np.pi * 220 * t[i0:i1]) * ramp
    spec = hpss_harmonic(stft((0.5 * (pluck + pad)).astype(np.float32), SR))
    frames = np.round(np.array([0.5, 2.5]) * spec.frame_rate).astype(int)
    feats = onset_features(spec, frames)
    assert feats.sustain_s[0] > 0.9
    assert feats.sustain_s[1] < 0.3
    assert feats.pitch[0] == pytest.approx(12 * np.log2(440 / 27.5), abs=1.0)


# ---------------------------------------------------------------------------------------------
# tempo
# ---------------------------------------------------------------------------------------------


@pytest.mark.parametrize("bpm", [80.0, 100.0, 128.0, 150.0, 174.0])
def test_tempo_click_track(bpm: float) -> None:
    beat = 60.0 / bpm
    times = np.arange(0.4, 14.0, beat)
    x = click_track(times, 14.5)
    res = detect_onsets(x, SR)
    est = estimate_tempo_and_phase(res.envelope, res.frame_rate, res.times)
    assert abs(est.bpm - bpm) / bpm < 0.01
    phase_err = (est.offset_s - 0.4) % beat
    assert min(phase_err, beat - phase_err) < 0.015
    assert 0 <= est.offset_s < est.beat_s


def test_tempo_octave_folding() -> None:
    # 60 BPM quarter clicks: the period is ambiguous; result must be an octave of 60 inside the
    # preferred range (folded up to 120), never a non-octave ratio.
    times = np.arange(0.5, 16.0, 1.0)
    res = detect_onsets(click_track(times, 16.5), SR)
    bpm, _ = estimate_tempo(res.envelope, res.frame_rate)
    assert tempo_error(bpm, 60.0)[1]
    assert 75.0 <= bpm < 185.0
    # very fast 8th-note clicks (300 events/min): folded down to 150
    times = np.arange(0.5, 12.0, 0.2)
    res = detect_onsets(click_track(times, 12.5), SR)
    bpm, _ = estimate_tempo(res.envelope, res.frame_rate)
    assert bpm == pytest.approx(150.0, rel=0.01)


def test_tempo_accented_pattern_prefers_beat_over_eighths() -> None:
    # strong clicks on beats, weak on 8ths at 100 BPM -> 100, not 200 (outside fold range anyway)
    # and not 50
    bpm = 100.0
    beat = 60 / bpm
    total = int(14 * SR)
    x = _place(total, np.arange(0.5, 13.5, beat), _click(), 1.0)
    x += _place(total, np.arange(0.5 + beat / 2, 13.5, beat), _click(seed=2), 0.3)
    res = detect_onsets(x.astype(np.float32), SR)
    est, _ = estimate_tempo(res.envelope, res.frame_rate)
    assert est == pytest.approx(bpm, rel=0.01)


@pytest.mark.parametrize("bpm", [150.0, 170.0])
def test_tempo_sixteenth_hat_trap(bpm: float) -> None:
    """Dense 16th hats made the full-band ACF pick 4/5 or 2/3 of the tempo (regression)."""
    x, _ = drum_song(bpm, 16.0, sixteenth_hats=True, melody=False)
    an = analyze(x, SR, CharterConfig(source="full"))
    assert abs(an.tempo.bpm - bpm) / bpm < 0.01


def test_bpm_hint_constrains_tempo() -> None:
    x, _ = drum_song(120.0, 12.0, sixteenth_hats=False, melody=False)
    an = analyze(x, SR, CharterConfig(bpm_hint=60.0, source="full"))
    assert an.tempo.bpm == pytest.approx(60.0, rel=0.03)


def test_tempo_short_envelope_returns_prior() -> None:
    assert estimate_tempo(np.zeros(5), 200.0, prior_bpm=123.0) == (123.0, 0.0)


@pytest.mark.parametrize("bpm", [79.0, 88.0, 112.0, 151.0, 166.0, 178.0])
@pytest.mark.parametrize("sixteenths", [False, True])
def test_tempo_metrical_level_with_melody(bpm: float, sixteenths: bool) -> None:
    """Kick + hats + 8th-note melody: no 2/3, 3/2 or octave errors inside the fold range."""
    x, _ = drum_song(bpm, 14.0, sixteenth_hats=sixteenths)
    assert abs(analyze(x, SR).tempo.bpm - bpm) / bpm < 0.01


def test_octave_env_halves_when_kicks_skip_beats() -> None:
    # Pulse of equal clicks every 0.25 s (240/min) with kicks only every 0.5 s: the bass says
    # the beat is 120 BPM even though the full-band pulse alone would be ambiguous.
    total = 14 * SR
    clicks = _place(total, np.arange(0.5, 13.5, 0.25), _hat(), 1.0)
    kicks = _place(total, np.arange(0.5, 13.5, 0.5), _kick(), 1.0)
    spec = stft((clicks + 0.5 * kicks).astype(np.float32), SR)
    env = band_envelope(spec, 30.0, 16000.0)
    bass = band_envelope(spec, 20.0, 200.0, OnsetParams(log_gamma=1.0))
    bpm, _ = estimate_tempo(env, spec.frame_rate, bpm_max=260.0, fold_hi=260.0, octave_env=bass)
    assert bpm == pytest.approx(120.0, rel=0.01)


@pytest.mark.parametrize(("bpm", "style"), [(88, "chill"), (124, "electro"), (178, "dnb")])
def test_songgen_tempo_octave(bpm: int, style: str) -> None:
    ref = generate_chart(bpm, 16000, 6, bpm, style)
    an = analyze(render_song(ref, SR), SR)
    assert an.tempo.bpm == pytest.approx(float(bpm), rel=0.005)


def test_refine_grid_and_tidy() -> None:
    true_bpm, off = 123.4, 0.137
    step = 60 / true_bpm / 2
    rng = np.random.default_rng(0)
    t = off + step * np.arange(0, 60) + rng.normal(0, 0.002, 60)
    bpm, o = refine_grid(t, 124.0, 0.14)
    assert bpm == pytest.approx(true_bpm, abs=0.1)
    assert o == pytest.approx(off, abs=0.005)
    # too few onsets -> unchanged input (offset wrapped into one beat)
    assert refine_grid(t[:3], 124.0, 0.14) == (124.0, pytest.approx(0.14))
    assert tidy_bpm(127.95) == 128.0 and tidy_bpm(127.7) == 127.7


# ---------------------------------------------------------------------------------------------
# quantisation, thinning, lanes, levels
# ---------------------------------------------------------------------------------------------


def test_quantize_snaps_and_merges() -> None:
    bpm, off = 120.0, 0.1  # 1/4 grid step = 0.125 s at subdiv 4
    times = np.array([0.1 + 0.01, 0.1 + 0.125 - 0.02, 0.1 + 0.125 + 0.01, 1.0])
    c = quantize(
        times,
        np.array([0.5, 0.4, 0.9, 0.3]),
        np.array([10.0, 20, 30, 40]),
        np.array([0.0, 0.5, 0.2, 0]),
        bpm,
        off,
        4,
    )
    assert [round(x.t, 6) for x in c] == [0.1, 0.225, round(0.1 + 7 * 0.125, 6)]
    merged = c[1]
    assert merged.strength == 0.9 and merged.pitch == 30.0 and merged.sustain_s == 0.5
    assert c[0].salience == pytest.approx(0.5 * 1.5)  # grid 0 = downbeat
    raw = quantize(times, np.ones(4), np.zeros(4), np.zeros(4), bpm, off, 4, enabled=False)
    assert [x.t for x in raw] == pytest.approx(list(times))


def test_metric_weight_order() -> None:
    assert metric_weight(0, 4) > metric_weight(4, 4) > metric_weight(2, 4) > metric_weight(1, 4)
    assert metric_weight(3, 0) == 1.0


def test_thin_density_limits() -> None:
    cands = [
        Candidate(
            t=i * 0.05,
            grid=i,
            strength=1.0 - (i % 3) * 0.1,
            pitch=0.0,
            sustain_s=0.0,
            raw_t=i * 0.05,
            salience=1.0 - (i % 3) * 0.1,
        )
        for i in range(200)
    ]
    out = thin_density(cands, min_gap_s=0.1, max_nps=4.0)
    ts = np.array([c.t for c in out])
    assert np.all(np.diff(ts) >= 0.1 - 0.002)
    for t0 in np.arange(0, 10, 0.05):
        assert np.sum((ts >= t0) & (ts <= t0 + 2.0)) <= 8
    assert thin_density([], 0.1, 4.0) == []


def test_level_profiles_monotonic() -> None:
    profs = [level_profile(lv) for lv in range(1, 11)]
    assert [p.level for p in profs] == list(range(1, 11))
    for a, b in zip(profs, profs[1:], strict=False):
        assert b.max_nps > a.max_nps
        assert b.subdiv >= a.subdiv
        assert b.min_gap_beats <= a.min_gap_beats
        assert b.chord_frac >= a.chord_frac
    assert level_profile(0).level == 1 and level_profile(42).level == 10


def test_preferred_lanes_follow_pitch() -> None:
    t = np.arange(8) * 0.25
    p = np.array([0, 10, 20, 30, 0, 10, 20, 30], dtype=float)
    assert list(preferred_lanes(t, p, 10.0)) == [0, 1, 2, 3, 0, 1, 2, 3]
    assert hand(0) == hand(1) == 0 and hand(2) == hand(3) == 1


def test_assign_lanes_rules() -> None:
    prof = level_profile(7)
    bpm = 120.0
    rng = np.random.default_rng(3)
    cands = []
    for i in range(160):
        t = 0.5 + i * 0.125
        sus = 1.2 if i % 17 == 0 else 0.0
        cands.append(
            Candidate(
                t=t,
                grid=i,
                strength=float(rng.random()),
                pitch=40.0,  # same pitch
                sustain_s=sus,
                raw_t=t,
            )
        )
    notes = assign_lanes(cands, bpm, prof)
    doc = {
        "version": 1,
        "meta": {
            "id": "x",
            "title": "x",
            "artist": "x",
            "bpm": 120,
            "offsetMs": 0,
            "level": 7,
            "lengthMs": 30000,
            "audio": {"type": "file", "src": "x"},
        },
        "notes": [n.to_dict() for n in notes],
    }
    validate_chart(doc)
    _check_spec(doc)
    assert any(n.type == "hold" for n in notes)
    assert any(a.t == b.t for a, b in zip(notes, notes[1:], strict=False))  # chords at level 7
    # identical pitches must not produce one long jack: lanes vary
    singles = [n for n in notes if n.type == "tap"]
    assert len({n.lane for n in singles}) == 4
    jacks = sum(
        1
        for a, b in zip(singles, singles[1:], strict=False)
        if a.lane == b.lane and b.t - a.t < 250
    )
    assert jacks <= len(singles) * 0.05
    assert assign_lanes([], bpm, prof) == []


# ---------------------------------------------------------------------------------------------
# end-to-end pipeline
# ---------------------------------------------------------------------------------------------


@pytest.fixture(scope="module")
def drum_wav(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, np.ndarray]:
    x, notes = drum_song(128.0, 20.0, sixteenth_hats=False)
    p = tmp_path_factory.mktemp("charter") / "My Test_Song.wav"
    wavfile.write(str(p), SR, np.round(x * 32767).astype(np.int16))
    return p, notes


def test_auto_chart_file_valid_and_meta(drum_wav: tuple[Path, np.ndarray]) -> None:
    path, notes_ref = drum_wav
    chart = auto_chart(path, level=6)
    doc = chart.to_dict()
    validate_chart(doc)
    _check_spec(doc)
    m = chart.meta
    assert m["id"] == "my-test_song" and m["title"] == "My Test Song"
    assert m["audio"] == {"type": "file", "src": path.name}
    assert m["bpm"] == pytest.approx(128.0, rel=0.005) and m["level"] == 6
    assert isinstance(m["offsetMs"], int)
    assert m["lengthMs"] >= 20000 - 1
    note_t = np.array([n.t for n in chart.notes]) / 1000.0
    # melody notes are charted (pitched onsets via HPSS), drums are not
    s = onset_f1(notes_ref, note_t, 0.05)
    assert s.precision > 0.9 and s.recall > 0.8


def test_auto_chart_meta_overrides(drum_wav: tuple[Path, np.ndarray]) -> None:
    chart = auto_chart(
        drum_wav[0], level=3, chart_id="Custom ID!", title="T", artist="A", audio_src="song.ogg"
    )
    assert chart.meta["id"] == "custom-id" and chart.meta["title"] == "T"
    assert chart.meta["artist"] == "A" and chart.meta["audio"]["src"] == "song.ogg"


def test_levels_scale_density(drum_wav: tuple[Path, np.ndarray]) -> None:
    x, sr = load_wav(drum_wav[0])
    an = analyze(x, sr)
    counts = []
    for lv in (1, 3, 5, 7, 10):
        ch = chart_from_analysis(an, lv)
        _check_spec(ch.to_dict())
        counts.append(len(ch.notes))
        prof = level_profile(lv)
        ts = np.unique([n.t for n in ch.notes])
        beat_ms = 60000.0 / ch.meta["bpm"]
        assert np.all(np.diff(ts) >= prof.min_gap_beats * beat_ms - 3)
        step = beat_ms / prof.subdiv
        on_grid = ((ts - ch.meta["offsetMs"]) / step) % 1.0
        assert np.all(np.minimum(on_grid, 1 - on_grid) < 0.02)
        if lv <= 5:
            assert not any(
                a.t == b.t for a, b in zip(ch.notes, ch.notes[1:], strict=False)
            )  # no chords
    assert counts == sorted(counts) and counts[0] < counts[-1]


def test_determinism(drum_wav: tuple[Path, np.ndarray]) -> None:
    a = auto_chart(drum_wav[0], level=8).to_dict()
    b = auto_chart(drum_wav[0], level=8).to_dict()
    assert json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)


def test_resample_and_stereo_invariance() -> None:
    x22, notes = drum_song(110.0, 12.0, sixteenth_hats=False, sr=22050)
    x44, _ = drum_song(110.0, 12.0, sixteenth_hats=False, sr=44100)
    c22 = auto_chart_signal(x22, 22050, level=5)
    c44 = auto_chart_signal(x44, 44100, level=5)
    assert c22.meta["bpm"] == pytest.approx(c44.meta["bpm"], rel=0.005)
    t22 = np.array([n.t for n in c22.notes]) / 1000
    t44 = np.array([n.t for n in c44.notes]) / 1000
    assert onset_f1(t22, t44, 0.02).f1 > 0.95
    stereo = np.stack([x22, x22], axis=1)
    assert auto_chart_signal(to_mono_float(stereo), 22050, level=5).to_dict() == c22.to_dict()


def test_no_quantize_keeps_raw_times() -> None:
    x, notes = drum_song(97.0, 12.0, sixteenth_hats=False)
    ch = auto_chart_signal(x, SR, level=10, config=CharterConfig(quantize=False))
    _check_spec(ch.to_dict())
    t = np.array([n.t for n in ch.notes]) / 1000
    s = onset_f1(notes, t, 0.02)
    assert s.precision > 0.9


def test_full_source_includes_drums() -> None:
    x, _ = drum_song(120.0, 12.0, sixteenth_hats=False, melody=False)
    an = analyze(x, SR, CharterConfig(source="auto"))
    assert an.source == "full"  # no pitched content -> falls back to all onsets
    ch = chart_from_analysis(an, 4)
    _check_spec(ch.to_dict())
    drums = np.arange(0.5, 11.5, 0.25)  # kicks on beats + hats on off-beats (120 BPM)
    t = np.array([n.t for n in ch.notes]) / 1000
    s = onset_f1(drums, t, 0.05)
    assert s.precision > 0.95 and s.tp >= 30
    with pytest.raises(ValueError):
        analyze(x, SR, CharterConfig(source="bogus"))


def test_silence_gives_valid_fallback_chart() -> None:
    ch = auto_chart_signal(np.zeros(8 * SR, dtype=np.float32), SR, level=4)
    doc = ch.to_dict()
    validate_chart(doc)
    _check_spec(doc)
    assert len(ch.notes) >= 1
    short = auto_chart_signal(np.zeros(SR // 2, dtype=np.float32), SR, level=1)
    assert len(short.notes) >= 1


def test_songgen_roundtrip_short() -> None:
    """Integration with P7: synth a generated chart, re-chart it, recover its note onsets."""
    ref = generate_chart(140, 20000, 5, 11, "electro")
    x = render_song(ref, SR)
    an = analyze(x, SR)
    assert an.tempo.bpm == pytest.approx(140.0, rel=0.005)
    ref_t = np.array([n.t for n in ref.notes]) / 1000
    assert onset_f1(ref_t, an.notes_src.times, 0.05).f1 > 0.95
    out = chart_from_analysis(an, 5)
    _check_spec(out.to_dict())
    assert onset_f1(ref_t, np.array([n.t for n in out.notes]) / 1000, 0.05).f1 > 0.9


def test_evaluate_chart_and_markdown(tmp_path: Path) -> None:
    ref = generate_chart(120, 15000, 4, 3, "pop")
    row = evaluate_chart(ref, tmp_path)
    assert isinstance(row, EvalRow)
    assert row.tempo_rel_error < 0.01 and row.detected.f1 > 0.95
    assert (tmp_path / f"{ref.id}.wav").is_file()
    md = format_markdown([row])
    assert "| chart |" in md and ref.id in md and "**mean**" in md


def test_chart_error_is_raised_for_invalid_docs() -> None:
    # sanity: the validator used by the pipeline really rejects overlaps
    bad = {
        "version": 1,
        "meta": {
            "id": "x",
            "title": "x",
            "artist": "x",
            "bpm": 120,
            "offsetMs": 0,
            "level": 1,
            "lengthMs": 1000,
            "audio": {"type": "file", "src": "a"},
        },
        "notes": [Note(t=100, lane=0).to_dict(), Note(t=150, lane=0).to_dict()],
    }
    with pytest.raises(ChartError):
        validate_chart(bad)


# ---------------------------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------------------------


def test_cli_writes_valid_chart(
    drum_wav: tuple[Path, np.ndarray], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    out = tmp_path / "out.json"
    rc = cli_main(
        [str(drum_wav[0]), "-o", str(out), "--level", "7", "--title", "Hello", "--id", "hello-7"]
    )
    assert rc == 0
    ch = load_chart(out)
    assert ch.meta["id"] == "hello-7" and ch.meta["title"] == "Hello" and ch.meta["level"] == 7
    _check_spec(ch.to_dict())
    assert "notes" in capsys.readouterr().out


def test_cli_missing_file(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    assert cli_main([str(tmp_path / "nope.wav")]) == 2
    assert "not found" in capsys.readouterr().err
