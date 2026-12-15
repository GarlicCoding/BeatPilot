"""Evaluation of the auto-charter against charts with known note times.

:func:`~.metrics.onset_f1` (re-exported here) scores estimated onset times against reference
times with a one-to-one matching inside a tolerance window (MIREX-style, default ±50 ms).

:func:`evaluate_charts` synthesises a WAV for each reference chart with
:func:`beatpilot.songgen.synth_wav` (P7), re-charts it and reports onset precision / recall / F1
and tempo error; ``python -m beatpilot.charter.evaluate`` writes ``ai/results/charter_eval.md``.
"""

from __future__ import annotations

import argparse
import tempfile
import time
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from ..chart import Chart, load_chart
from ..songgen import synth_wav
from .audio import load_wav
from .core import CharterConfig, analyze, chart_from_analysis
from .metrics import OnsetScore, onset_f1, tempo_error

__all__ = [
    "OnsetScore",
    "onset_f1",
    "tempo_error",
    "EvalRow",
    "evaluate_chart",
    "evaluate_charts",
    "format_markdown",
    "main",
]


@dataclass(frozen=True)
class EvalRow:
    """Evaluation result for one reference chart."""

    chart_id: str
    level: int
    ref_bpm: float
    est_bpm: float
    ref_onsets: int
    source: str
    detected: OnsetScore
    """Raw note-onset detections (before quantisation / thinning) vs. reference."""
    charted: OnsetScore
    """Final re-charted note times at the reference level vs. reference."""
    charted_notes: int
    seconds: float
    holds: OnsetScore = OnsetScore(0, 0, 0)
    """Hold heads of the re-chart vs. reference hold heads (±tolerance)."""

    @property
    def tempo_rel_error(self) -> float:
        """Relative tempo error."""
        return tempo_error(self.est_bpm, self.ref_bpm)[0]


def evaluate_chart(
    ref: Chart, workdir: Path, tol_s: float = 0.05, config: CharterConfig | None = None
) -> EvalRow:
    """Synthesise ``ref``'s song into ``workdir``, re-chart it and score it."""
    cfg = config or CharterConfig()
    level = int(ref.meta["level"])
    wav = synth_wav(ref, workdir / f"{ref.id}.wav")
    t0 = time.perf_counter()
    x, sr = load_wav(wav)
    an = analyze(x, sr, cfg)
    out = chart_from_analysis(
        an,
        level,
        chart_id=f"{ref.id}-auto",
        title=f"{ref.meta['title']} (auto)",
        audio_src=wav.name,
        do_quantize=cfg.quantize,
    )
    secs = time.perf_counter() - t0
    ref_t = np.array([n.t for n in ref.notes], dtype=np.float64) / 1000.0
    out_t = np.array([n.t for n in out.notes], dtype=np.float64) / 1000.0
    return EvalRow(
        chart_id=ref.id,
        level=level,
        ref_bpm=float(ref.meta["bpm"]),
        est_bpm=float(out.meta["bpm"]),
        ref_onsets=int(np.unique(ref_t).size),
        source=an.source,
        detected=onset_f1(ref_t, an.notes_src.times, tol_s),
        charted=onset_f1(ref_t, out_t, tol_s),
        charted_notes=len(out.notes),
        seconds=secs,
        holds=onset_f1(
            [n.t / 1000.0 for n in ref.notes if n.type == "hold"],
            [n.t / 1000.0 for n in out.notes if n.type == "hold"],
            tol_s,
        ),
    )


def evaluate_charts(
    paths: Sequence[Path], tol_s: float = 0.05, config: CharterConfig | None = None
) -> list[EvalRow]:
    """Evaluate every chart file in ``paths`` (WAVs go to a temporary directory)."""
    rows: list[EvalRow] = []
    with tempfile.TemporaryDirectory(prefix="charter_eval_") as tmp:
        for p in paths:
            rows.append(evaluate_chart(load_chart(p), Path(tmp), tol_s, config))
    return rows


def format_markdown(rows: Sequence[EvalRow], tol_s: float = 0.05) -> str:
    """Render evaluation rows as the ``charter_eval.md`` report."""
    tol_ms = int(round(tol_s * 1000))
    lines = [
        "# Auto-charter evaluation (P8)",
        "",
        "Method: each built-in chart in `charts/*.json` is rendered to WAV with "
        "`beatpilot.songgen.synth_wav` (kick on every beat, hi-hats on off-beats, one pluck per "
        "note, pads under holds), then re-charted with `beatpilot.charter` at the chart's own "
        "level. "
        f"Onsets are matched one-to-one within ±{tol_ms} ms against the original note times "
        "(chord notes merged into one onset).",
        "",
        "- **Detected** = raw note-onset detections (HPSS melodic onsets, before grid quantisation "
        "and density thinning) - measures the DSP front end.",
        "- **Charted** = note times of the final, playable chart - recall is bounded by the "
        "level's density limits, precision shows how many chart notes land on a real note; "
        "`charted notes` counts chord members separately (they share one onset).",
        "- Tempo error = |est - ref| / ref.",
        "",
        "| chart | lvl | ref BPM | est BPM | tempo err | ref onsets | detected P | detected R "
        "| detected F1 | charted notes | charted P | charted R | charted F1 | time (s) |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for r in rows:
        d, c = r.detected, r.charted
        lines.append(
            f"| {r.chart_id} | {r.level} | {r.ref_bpm:g} | {r.est_bpm:g} "
            f"| {100 * r.tempo_rel_error:.2f}% | {r.ref_onsets} "
            f"| {d.precision:.3f} | {d.recall:.3f} | {d.f1:.3f} | {r.charted_notes} "
            f"| {c.precision:.3f} | {c.recall:.3f} | {c.f1:.3f} | {r.seconds:.1f} |"
        )
    if rows:

        def mean(v: Sequence[float]) -> float:
            return float(np.mean(v))

        lines.append(
            f"| **mean** | | | | {100 * mean([r.tempo_rel_error for r in rows]):.2f}% | "
            f"| {mean([r.detected.precision for r in rows]):.3f} "
            f"| {mean([r.detected.recall for r in rows]):.3f} "
            f"| **{mean([r.detected.f1 for r in rows]):.3f}** | "
            f"| {mean([r.charted.precision for r in rows]):.3f} "
            f"| {mean([r.charted.recall for r in rows]):.3f} "
            f"| {mean([r.charted.f1 for r in rows]):.3f} | |"
        )
    lines += [
        "",
        "## Holds",
        "",
        "Hold heads of the re-chart vs. hold heads of the original (±"
        f"{tol_ms} ms). In the synth, a hold is a pad an octave below the pluck; the charter "
        "marks an onset as a hold when one of its newly-appearing spectral bins sustains for "
        "≥ `hold_min_beats` (0.75-1 beat by level), so original holds shorter than that "
        "(often 1/2 beat) cannot be recovered and the pads' chorus beating shortens some "
        "measured sustains. Hold detection is the weakest part of the pipeline.",
        "",
        "| chart | ref holds | charted holds | correct | hold P | hold R |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for r in rows:
        h = r.holds
        lines.append(
            f"| {r.chart_id} | {h.tp + h.fn} | {h.tp + h.fp} | {h.tp} "
            f"| {h.precision:.2f} | {h.recall:.2f} |"
        )
    lines += [
        "",
        "## Notes",
        "",
        "- Tempo: ACF of full-band + 2x bass-band log flux, metrical (2/3, 3/2, 3/4, 4/3) check "
        "on direct ACF peaks plus a half-beat term, octave check against a near-linear bass "
        "flux, prior centred at 140 BPM; final BPM folded into [75, 185). Songs outside that "
        "range come out at half/double tempo by design.",
        "- Remaining onset errors (measured on these charts): the false negatives are all in "
        "kilowatt-comet's 1/16-note runs (88 ms apart at 170 BPM), where the previous pluck is "
        "still ringing and the new attack adds little flux; false positives are few (<= 4 per "
        "song), about half of them inside chorus-beating hold pads.",
        "- `time (s)` = load + analysis + charting of one song (STFT, HPSS, onsets, tempo, "
        "features, quantise, lanes) on a shared 2-core machine.",
        "",
        "Reproduce: `cd ai && python -m beatpilot.charter.evaluate` "
        "(writes this file; WAVs are created in a temporary directory and deleted).",
        "",
    ]
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    """CLI: evaluate charts and write the markdown report."""
    root = Path(__file__).resolve().parents[3]
    ap = argparse.ArgumentParser(prog="python -m beatpilot.charter.evaluate")
    ap.add_argument(
        "charts",
        nargs="*",
        type=Path,
        help="chart JSON files (default: <repo>/charts/*.json except index.json)",
    )
    ap.add_argument(
        "-o", "--output", type=Path, default=root / "ai" / "results" / "charter_eval.md"
    )
    ap.add_argument("--tol-ms", type=float, default=50.0)
    args = ap.parse_args(argv)
    paths = args.charts or sorted(
        p for p in (root / "charts").glob("*.json") if p.name != "index.json"
    )
    tol = args.tol_ms / 1000.0
    rows = evaluate_charts(paths, tol)
    md = format_markdown(rows, tol)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(md, encoding="utf-8")
    print(md)
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
