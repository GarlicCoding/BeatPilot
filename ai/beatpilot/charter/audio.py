"""Audio I/O and short-time Fourier transform helpers (numpy/scipy only).

Everything in the auto-charter works on a mono float32 signal in ``[-1, 1]`` and on a
magnitude spectrogram computed with a *centred* Hann-window STFT, i.e. frame ``i`` is
centred on sample ``i * hop``.  This makes frame times simply ``i * hop / sr``.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np
from scipy.io import wavfile
from scipy.ndimage import median_filter

__all__ = [
    "Spectrogram",
    "load_wav",
    "to_mono_float",
    "stft",
    "default_fft_params",
    "hpss_harmonic",
]


def to_mono_float(data: np.ndarray) -> np.ndarray:
    """Convert raw PCM samples (any common dtype, mono or multi-channel) to mono float32.

    Integer formats are scaled to ``[-1, 1)``; ``uint8`` is treated as offset-binary.
    Multi-channel input (``shape == (n, channels)``) is averaged.
    """
    arr = np.asarray(data)
    if arr.dtype == np.uint8:
        x = (arr.astype(np.float32) - 128.0) / 128.0
    elif np.issubdtype(arr.dtype, np.integer):
        x = arr.astype(np.float32) / float(np.iinfo(arr.dtype).max + 1)
    else:
        x = arr.astype(np.float32)
    if x.ndim == 2:
        x = x.mean(axis=1)
    elif x.ndim != 1:
        raise ValueError(f"expected 1-D or 2-D audio array, got shape {arr.shape}")
    return np.ascontiguousarray(x, dtype=np.float32)


def load_wav(path: str | Path) -> tuple[np.ndarray, int]:
    """Read a WAV file and return ``(mono_float32_samples, sample_rate)``."""
    sr, data = wavfile.read(str(path))
    x = to_mono_float(data)
    if x.size == 0:
        raise ValueError(f"{path}: empty audio")
    return x, int(sr)


def default_fft_params(sr: int) -> tuple[int, int]:
    """Return ``(n_fft, hop)`` giving ~23 ms windows and a 5 ms hop for sample rate ``sr``."""
    n_fft = 1 << int(round(np.log2(max(sr * 0.023, 64.0))))
    hop = max(1, int(round(sr * 0.005)))
    return n_fft, hop


@dataclass(frozen=True)
class Spectrogram:
    """Magnitude spectrogram of a centred STFT.

    Attributes:
        mag: ``(n_frames, n_bins)`` float32 magnitudes.
        sr: sample rate in Hz.
        n_fft: FFT size in samples.
        hop: hop size in samples.
    """

    mag: np.ndarray
    sr: int
    n_fft: int
    hop: int

    @property
    def frame_rate(self) -> float:
        """Frames per second."""
        return self.sr / self.hop

    @property
    def n_frames(self) -> int:
        """Number of frames."""
        return int(self.mag.shape[0])

    @property
    def times(self) -> np.ndarray:
        """Centre time (seconds) of every frame."""
        return np.arange(self.n_frames) * (self.hop / self.sr)

    @property
    def freqs(self) -> np.ndarray:
        """Centre frequency (Hz) of every bin."""
        return np.fft.rfftfreq(self.n_fft, d=1.0 / self.sr)


def stft(x: np.ndarray, sr: int, n_fft: int | None = None, hop: int | None = None) -> Spectrogram:
    """Centred Hann-window STFT magnitude of a mono signal.

    The signal is zero-padded by ``n_fft // 2`` on both sides so frame ``i`` is centred on
    sample ``i * hop``.  Frames are processed in blocks to bound peak memory use.
    """
    d_fft, d_hop = default_fft_params(sr)
    n_fft = int(n_fft or d_fft)
    hop = int(hop or d_hop)
    if n_fft <= 0 or hop <= 0:
        raise ValueError("n_fft and hop must be positive")
    x = np.asarray(x, dtype=np.float32)
    pad = n_fft // 2
    xp = np.concatenate([np.zeros(pad, np.float32), x, np.zeros(pad + n_fft, np.float32)])
    n_frames = 1 + len(x) // hop
    window = np.hanning(n_fft + 1)[:-1].astype(np.float32)  # periodic Hann
    frames = np.lib.stride_tricks.as_strided(
        xp, shape=(n_frames, n_fft), strides=(xp.strides[0] * hop, xp.strides[0]), writeable=False
    )
    out = np.empty((n_frames, n_fft // 2 + 1), dtype=np.float32)
    block = 2048
    for s in range(0, n_frames, block):
        out[s : s + block] = np.abs(np.fft.rfft(frames[s : s + block] * window, axis=1))
    return Spectrogram(mag=out, sr=int(sr), n_fft=n_fft, hop=hop)


def hpss_harmonic(
    spec: Spectrogram,
    time_width_ms: float = 85.0,
    freq_width_hz: float = 730.0,
    fmax_hz: float = 4000.0,
    power: float = 2.0,
) -> Spectrogram:
    """Harmonic part of a median-filtering harmonic/percussive separation (Fitzgerald 2010).

    Harmonic content forms horizontal ridges (stable over time), percussive content vertical
    ridges (broadband, short).  ``H = median_t(|X|)``, ``P = median_f(|X|)`` and the soft Wiener
    mask ``H^p / (H^p + P^p)`` keeps pitched energy - plucks, keys, vocals, pads - while removing
    kick clicks and hi-hats.  Bins above ``fmax_hz`` are zeroed (they are not needed downstream
    and skipping them keeps the median filters cheap).
    """
    keep = spec.freqs <= fmax_hz
    m = spec.mag[:, keep]
    tw = max(3, int(round(time_width_ms * 1e-3 * spec.frame_rate)) | 1)
    bin_hz = spec.sr / spec.n_fft
    fw = max(3, int(round(freq_width_hz / bin_hz)) | 1)
    h = median_filter(m, size=(tw, 1), mode="nearest")
    p = median_filter(m, size=(1, fw), mode="nearest")
    hp, pp = h**power, p**power
    mask = hp / (hp + pp + 1e-12)
    out = np.zeros_like(spec.mag)
    out[:, keep] = m * mask
    return Spectrogram(mag=out, sr=spec.sr, n_fft=spec.n_fft, hop=spec.hop)
