"""Copyright-free song synthesis from a chart (module P7, SPEC section 6).

The music is generated from the chart itself, so audio and notes are always in sync:

* **kick** on every beat (from ``bpm`` / ``offsetMs``),
* **hi-hat** on every off-beat 8th (busier 16th hats for ``breaks`` / ``dnb``),
* **pluck** per note - pitch from the lane, a seed-chosen scale/root and a 4-chord progression
  that changes every bar,
* **pad** sustained for the duration of each hold.

Everything is vectorised with numpy: each instrument's one-shot sample is scatter-added at all of
its hit times at once (``np.bincount``), so a 90 s song renders in
well under a second. The same chart (same seed) always renders the same bytes.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
from scipy.io import wavfile

# Seed-selectable scales (semitone offsets) and progressions (scale degrees, one per bar).
SCALES: tuple[tuple[int, ...], ...] = (
    (0, 3, 5, 7, 10),  # minor pentatonic
    (0, 2, 4, 7, 9),  # major pentatonic
    (0, 2, 3, 5, 7, 9, 10),  # dorian
    (0, 2, 3, 5, 7, 8, 10),  # natural minor
    (0, 2, 4, 5, 7, 9, 11),  # major
)
PROGRESSIONS: tuple[tuple[int, ...], ...] = ((0, 4, 5, 3), (0, 5, 3, 4), (0, 3, 4, 4), (5, 3, 0, 4))
LANE_DEGREES = (0, 2, 4, 7)  # lane -> scale step above the chord root (root, 3rd, 5th, octave)


def _meta_and_notes(chart: Any) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Accept a ``Chart`` dataclass or a SPEC chart dict."""
    if isinstance(chart, dict):
        meta, notes = chart["meta"], chart["notes"]
    else:
        meta, notes = chart.meta, chart.notes
    out = []
    for n in notes:
        if isinstance(n, dict):
            out.append(
                {
                    "t": n["t"],
                    "lane": n["lane"],
                    "type": n.get("type", "tap"),
                    "dur": n.get("dur", 0) or 0,
                }
            )
        else:
            out.append({"t": n.t, "lane": n.lane, "type": n.type, "dur": getattr(n, "dur", 0) or 0})
    return dict(meta), out


def _midi_to_hz(m: np.ndarray | float) -> np.ndarray:
    return 440.0 * 2.0 ** ((np.asarray(m, dtype=float) - 69.0) / 12.0)


def _kick(sr: int) -> np.ndarray:
    t = np.arange(int(0.25 * sr)) / sr
    freq = 45 + 110 * np.exp(-t * 30)  # pitch sweep 155 -> 45 Hz
    phase = 2 * np.pi * np.cumsum(freq) / sr
    return np.sin(phase) * np.exp(-t * 14)


def _hat(sr: int, rng: np.random.Generator) -> np.ndarray:
    n = int(0.05 * sr)
    noise = rng.standard_normal(n)
    noise = np.diff(noise, prepend=0.0)  # crude high-pass
    return noise * np.exp(-np.arange(n) / sr * 90) * 0.25


def _pluck(sr: int, hz: float, bright: float) -> np.ndarray:
    t = np.arange(int(0.35 * sr)) / sr
    env = np.exp(-t * 9) * (1 - np.exp(-t * 400))
    w = 2 * np.pi * hz * t
    tone = (
        np.sin(w)
        + bright * 0.5 * np.sin(2 * w) * np.exp(-t * 12)
        + 0.25 * np.sin(3 * w) * np.exp(-t * 20)
    )
    out: np.ndarray = tone * env
    return out


def _overlay(
    total: int, times_ms: np.ndarray, sample: np.ndarray, sr: int, gains: np.ndarray | None = None
) -> np.ndarray:
    """Mix ``sample`` at every hit time (vectorised scatter-add with ``np.bincount``)."""
    out = np.zeros(total)
    idx = np.round(np.asarray(times_ms, dtype=float) * sr / 1000.0).astype(np.int64)
    g = np.ones(len(idx)) if gains is None else np.asarray(gains, dtype=float)
    keep = (idx >= 0) & (idx < total)
    idx, g = idx[keep], g[keep]
    if idx.size == 0:
        return out
    offs = np.arange(len(sample), dtype=np.int64)
    chunk = max(1, 4_000_000 // len(sample))  # bound temporary memory
    for c in range(0, len(idx), chunk):
        pos = (idx[c : c + chunk, None] + offs[None, :]).ravel()
        w = (g[c : c + chunk, None] * sample[None, :]).ravel()
        valid = pos < total
        out += np.bincount(pos[valid], weights=w[valid], minlength=total)[:total]
    return out


def song_params(seed: int) -> dict[str, Any]:
    """Seed -> musical key: ``root`` (MIDI), ``scale`` and ``progression``."""
    rng = np.random.default_rng(int(seed) & 0xFFFFFFFF)
    return {
        "root": int(57 + rng.integers(0, 7)),  # A3..D#4
        "scale": SCALES[int(rng.integers(len(SCALES)))],
        "progression": PROGRESSIONS[int(rng.integers(len(PROGRESSIONS)))],
    }


def note_midi(lane: int, t_ms: float, bpm: float, offset_ms: float, params: dict[str, Any]) -> int:
    """MIDI pitch of a pluck: chord root of the current bar + lane degree in the seed scale."""
    scale: tuple[int, ...] = params["scale"]
    prog: tuple[int, ...] = params["progression"]
    bar = int(max(0.0, t_ms - offset_ms) // (4 * 60000.0 / bpm))
    step = prog[bar % len(prog)] + LANE_DEGREES[lane % len(LANE_DEGREES)]
    octave, deg = divmod(step, len(scale))
    return int(params["root"] + 12 * octave + scale[deg])


def render_song(chart: Any, sr: int = 44100) -> np.ndarray:
    """Render the chart's synth song to a float32 mono signal in [-1, 1]."""
    meta, notes = _meta_and_notes(chart)
    bpm = float(meta["bpm"])
    offset = float(meta.get("offsetMs", 0))
    length_ms = float(
        meta.get("lengthMs", max((n["t"] + n["dur"] for n in notes), default=0) + 2000)
    )
    audio = meta.get("audio") or {}
    seed = int(audio.get("seed", 0))
    style = str(audio.get("style", "electro"))
    rng = np.random.default_rng(int(seed) & 0xFFFFFFFF)
    params = song_params(seed)

    total = int(length_ms * sr / 1000.0) + 1
    beat_ms = 60000.0 / bpm
    beats = offset + beat_ms * np.arange(int((length_ms - offset) // beat_ms) + 1)
    mix = np.zeros(total)

    # drums
    mix += 0.9 * _overlay(total, beats, _kick(sr), sr)
    if style in ("breaks", "dnb"):
        hat_t = offset + beat_ms / 4 * np.arange(int((length_ms - offset) // (beat_ms / 4)) + 1)
        accents = np.where(np.arange(len(hat_t)) % 2 == 1, 0.8, 0.35)
        mix += _overlay(total, hat_t, _hat(sr, rng), sr, accents)
    else:
        mix += 0.8 * _overlay(total, beats + beat_ms / 2, _hat(sr, rng), sr)

    # plucks: one convolution per distinct pitch
    if notes:
        bright = {"chill": 0.3, "pop": 0.6}.get(style, 0.9)
        t_arr = np.array([n["t"] for n in notes], dtype=float)
        pitches = np.array([note_midi(n["lane"], n["t"], bpm, offset, params) for n in notes])
        for m in np.unique(pitches):
            sel = pitches == m
            mix += 0.35 * _overlay(total, t_arr[sel], _pluck(sr, float(_midi_to_hz(m)), bright), sr)

    # pads for holds (vectorised per hold segment: a few dozen holds at most)
    attack = int(0.03 * sr)
    for n in notes:
        if n["type"] != "hold" or n["dur"] <= 0:
            continue
        i0 = int(n["t"] * sr / 1000.0)
        i1 = min(total, int((n["t"] + n["dur"]) * sr / 1000.0))
        if i1 <= i0:
            continue
        hz = float(_midi_to_hz(note_midi(n["lane"], n["t"], bpm, offset, params) - 12))
        tt = np.arange(i1 - i0) / sr
        env = np.minimum(1.0, np.arange(i1 - i0) / attack) * np.minimum(
            1.0, (i1 - i0 - np.arange(i1 - i0)) / attack
        )
        pad = (
            np.sin(2 * np.pi * hz * tt)
            + 0.5 * np.sin(2 * np.pi * hz * 1.005 * tt)
            + 0.3 * np.sin(4 * np.pi * hz * tt)
        )
        mix[i0:i1] += 0.18 * pad * env

    peak = float(np.max(np.abs(mix))) if mix.size else 0.0
    if peak > 0:
        mix *= 0.9 / peak
    return mix.astype(np.float32)


def synth_wav(chart: Any, path: str | Path, sr: int = 44100) -> Path:
    """Render ``chart`` (``Chart`` or SPEC dict) to a 16-bit mono WAV file; return its path."""
    signal = render_song(chart, sr)
    pcm = np.clip(np.round(signal * 32767.0), -32768, 32767).astype(np.int16)
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    wavfile.write(str(out), sr, pcm)
    return out
