# Auto-charter evaluation (P8)

Method: each built-in chart in `charts/*.json` is rendered to WAV with `beatpilot.songgen.synth_wav` (kick on every beat, hi-hats on off-beats, one pluck per note, pads under holds), then re-charted with `beatpilot.charter` at the chart's own level. Onsets are matched one-to-one within ±50 ms against the original note times (chord notes merged into one onset).

- **Detected** = raw note-onset detections (HPSS melodic onsets, before grid quantisation and density thinning) - measures the DSP front end.
- **Charted** = note times of the final, playable chart - recall is bounded by the level's density limits, precision shows how many chart notes land on a real note; `charted notes` counts chord members separately (they share one onset).
- Tempo error = |est - ref| / ref.

| chart | lvl | ref BPM | est BPM | tempo err | ref onsets | detected P | detected R | detected F1 | charted notes | charted P | charted R | charted F1 | time (s) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| glass-horizon | 6 | 132 | 132 | 0.00% | 241 | 0.996 | 1.000 | 0.998 | 251 | 0.996 | 0.996 | 0.996 | 1.6 |
| kilowatt-comet | 10 | 170 | 170 | 0.00% | 610 | 1.000 | 0.980 | 0.990 | 688 | 1.000 | 0.949 | 0.974 | 1.8 |
| morning-circuit | 4 | 118 | 118 | 0.00% | 157 | 0.981 | 1.000 | 0.991 | 160 | 0.981 | 1.000 | 0.991 | 1.9 |
| paper-lantern-drift | 2 | 100 | 100 | 0.00% | 78 | 0.951 | 1.000 | 0.975 | 80 | 0.950 | 0.974 | 0.962 | 1.2 |
| prism-runner | 8 | 150 | 150 | 0.00% | 462 | 0.996 | 1.000 | 0.998 | 488 | 0.995 | 0.939 | 0.967 | 1.7 |
| **mean** | | | | 0.00% | | 0.985 | 0.996 | **0.990** | | 0.985 | 0.972 | 0.978 | |

## Holds

Hold heads of the re-chart vs. hold heads of the original (±50 ms). In the synth, a hold is a pad an octave below the pluck; the charter marks an onset as a hold when one of its newly-appearing spectral bins sustains for ≥ `hold_min_beats` (0.75-1 beat by level), so original holds shorter than that (often 1/2 beat) cannot be recovered and the pads' chorus beating shortens some measured sustains. Hold detection is the weakest part of the pipeline.

| chart | ref holds | charted holds | correct | hold P | hold R |
|---|---:|---:|---:|---:|---:|
| glass-horizon | 21 | 9 | 9 | 1.00 | 0.43 |
| kilowatt-comet | 13 | 35 | 4 | 0.11 | 0.31 |
| morning-circuit | 17 | 1 | 1 | 1.00 | 0.06 |
| paper-lantern-drift | 18 | 1 | 1 | 1.00 | 0.06 |
| prism-runner | 13 | 17 | 7 | 0.41 | 0.54 |

## Notes

- Tempo: ACF of full-band + 2x bass-band log flux, metrical (2/3, 3/2, 3/4, 4/3) check on direct ACF peaks plus a half-beat term, octave check against a near-linear bass flux, prior centred at 140 BPM; final BPM folded into [75, 185). Songs outside that range come out at half/double tempo by design.
- Remaining onset errors (measured on these charts): the false negatives are all in kilowatt-comet's 1/16-note runs (88 ms apart at 170 BPM), where the previous pluck is still ringing and the new attack adds little flux; false positives are few (<= 4 per song), about half of them inside chorus-beating hold pads.
- `time (s)` = load + analysis + charting of one song (STFT, HPSS, onsets, tempo, features, quantise, lanes) on a shared 2-core machine.

Reproduce: `cd ai && python -m beatpilot.charter.evaluate` (writes this file; WAVs are created in a temporary directory and deleted).
