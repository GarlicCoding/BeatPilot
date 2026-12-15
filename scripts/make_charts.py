#!/usr/bin/env python3
"""Generate the 5 built-in BeatPilot charts and ``charts/index.json``.

Usage (from the repo root)::

    python scripts/make_charts.py                 # writes charts/*.json + charts/index.json
    python scripts/make_charts.py --wav out_wavs  # also renders each song to WAV

All songs are original, procedurally generated and copyright-free (see SPEC section 6).
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ai"))

from beatpilot.chartgen import generate_chart, save_chart_json  # noqa: E402
from beatpilot.songgen import synth_wav  # noqa: E402


@dataclass(frozen=True)
class SongSpec:
    """Definition of one built-in song."""

    id: str
    title: str
    level: int
    bpm: int
    length_ms: int
    seed: int
    style: str


BUILTIN_SONGS: tuple[SongSpec, ...] = (
    SongSpec("paper-lantern-drift", "Paper Lantern Drift", 2, 100, 72000, 11, "chill"),
    SongSpec("morning-circuit", "Morning Circuit", 4, 118, 76000, 23, "pop"),
    SongSpec("glass-horizon", "Glass Horizon", 6, 132, 80000, 37, "electro"),
    SongSpec("prism-runner", "Prism Runner", 8, 150, 84000, 41, "breaks"),
    SongSpec("kilowatt-comet", "Kilowatt Comet", 10, 170, 88000, 59, "dnb"),
)


def build(out_dir: Path, wav_dir: Path | None = None) -> list[dict]:
    """Write all built-in charts (and optionally WAVs); return the index entries."""
    out_dir.mkdir(parents=True, exist_ok=True)
    index: list[dict] = []
    for s in BUILTIN_SONGS:
        chart = generate_chart(
            s.bpm, s.length_ms, s.level, s.seed, s.style, chart_id=s.id, title=s.title
        )
        d = save_chart_json(chart, out_dir / f"{s.id}.json")
        index.append(
            {
                "id": s.id,
                "title": s.title,
                "level": s.level,
                "bpm": s.bpm,
                "url": f"charts/{s.id}.json",
            }
        )
        holds = sum(1 for n in d["notes"] if n["type"] == "hold")
        print(
            f"{s.id:22s} L{s.level:<2d} {s.bpm} BPM  {len(d['notes']):4d} notes  {holds:3d} holds"
        )
        if wav_dir is not None:
            synth_wav(d, wav_dir / f"{s.id}.wav")
    (out_dir / "index.json").write_text(json.dumps(index, indent=2) + "\n", encoding="utf-8")
    return index


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", type=Path, default=ROOT / "charts")
    ap.add_argument(
        "--wav", type=Path, default=None, help="also render WAV files into this directory"
    )
    args = ap.parse_args()
    build(args.out, args.wav)


if __name__ == "__main__":
    main()
