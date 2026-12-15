"""Lane assignment with anti-jack / hand-alternation rules, holds and chords.

Each candidate gets a *preferred* lane from its pitch rank within a sliding window (lower pitch
-> left, like a piano roll), then the actual lane is chosen greedily in time order by minimising

``cost(l) = |l - preferred| + jack_penalty + hand_penalty``

over the lanes that are free (SPEC §2: a lane's next head must be > previous end + ``laneGapMs``).

* **anti-jack**: re-using a lane hit less than ``jack_min_beats`` ago costs ``+10`` (so a jack only
  happens when every other lane is blocked);
* **hand alternation**: when consecutive notes are closer than ``alt_beats`` and use the same
  hand (lanes 0-1 = left, 2-3 = right) the cost is ``+1.5``;
* **holds**: candidates whose sustain exceeds ``hold_min_beats`` become holds (duration rounded
  to the grid, capped at 4 beats) while fewer than ``max_holds`` holds are active;
* **chords**: the strongest ``chord_frac`` of on-beat candidates get a second tap on the other
  hand (levels >= 6).
"""

from __future__ import annotations

import numpy as np

from ..chart import Note
from ..rules import RULES
from .levels import LevelProfile
from .quantize import Candidate

__all__ = ["preferred_lanes", "assign_lanes", "hand"]

LANES = int(RULES.lanes)
JACK_PENALTY = 10.0
HAND_PENALTY = 1.5


def hand(lane: int) -> int:
    """0 for the left hand (lanes 0, 1), 1 for the right hand (lanes 2, 3)."""
    return 0 if lane < LANES // 2 else 1


def preferred_lanes(times_s: np.ndarray, pitch: np.ndarray, window_s: float) -> np.ndarray:
    """Map each pitch to a lane by its percentile among pitches within ``±window_s / 2``."""
    t = np.asarray(times_s, dtype=np.float64)
    p = np.asarray(pitch, dtype=np.float64)
    out = np.zeros(t.size, dtype=int)
    half = window_s / 2
    for i in range(t.size):
        lo = int(np.searchsorted(t, t[i] - half))
        hi = int(np.searchsorted(t, t[i] + half, side="right"))
        w = p[lo:hi]
        pct = (np.sum(w < p[i] - 0.5) + 0.5 * np.sum(np.abs(w - p[i]) <= 0.5)) / max(w.size, 1)
        out[i] = min(LANES - 1, int(pct * LANES))
    return out


def assign_lanes(cands: list[Candidate], bpm: float, profile: LevelProfile) -> list[Note]:
    """Turn time-sorted candidates into SPEC-valid notes (sorted by ``(t, lane)``)."""
    if not cands:
        return []
    beat_ms = 60000.0 / bpm
    step_ms = beat_ms / profile.subdiv
    gap_rule = int(RULES.lane_gap_ms)
    min_hold = int(RULES.min_hold_dur)
    times = np.array([c.t for c in cands])
    pref = preferred_lanes(times, np.array([c.pitch for c in cands]), window_s=8 * beat_ms / 1000)

    # chord selection: strongest on-beat candidates
    chord = np.zeros(len(cands), dtype=bool)
    if profile.chord_frac > 0:
        on_beat = [i for i, c in enumerate(cands) if c.grid % profile.subdiv == 0]
        n_chord = int(round(profile.chord_frac * len(cands)))
        for i in sorted(on_beat, key=lambda i: -cands[i].strength)[:n_chord]:
            chord[i] = True

    lane_end = [-(10**9)] * LANES  # end time (ms) of last note in lane (hold tail included)
    lane_head = [-(10**9)] * LANES  # head time of last note in lane
    hold_ends: list[int] = []
    prev_lane: int | None = None
    prev_t = -(10**9)
    jack_ms = profile.jack_min_beats * beat_ms
    alt_ms = profile.alt_beats * beat_ms
    notes: list[Note] = []

    def free(lane: int, t: int) -> bool:
        return t > lane_end[lane] + gap_rule

    def cost(lane: int, t: int, p: int) -> float:
        c: float = abs(lane - p)
        if t - lane_head[lane] < jack_ms:
            c += JACK_PENALTY
        if prev_lane is not None and t - prev_t < alt_ms and hand(lane) == hand(prev_lane):
            c += HAND_PENALTY
        return c

    for i, cand in enumerate(cands):
        t = int(round(cand.t * 1000))
        if t < 0:
            continue
        options = [ln for ln in range(LANES) if free(ln, t)]
        if not options:
            continue
        lane = min(options, key=lambda ln: (cost(ln, t, int(pref[i])), abs(ln - int(pref[i])), ln))

        # hold?
        dur = 0
        hold_ends = [e for e in hold_ends if e + gap_rule >= t]
        sustain_ms = cand.sustain_s * 1000.0
        if sustain_ms >= profile.hold_min_beats * beat_ms and len(hold_ends) < profile.max_holds:
            dur = int(round(min(round(sustain_ms / step_ms) * step_ms, 4 * beat_ms)))
            if dur < min_hold:
                dur = 0
        notes.append(Note(t=t, lane=lane, type="hold" if dur else "tap", dur=dur))
        lane_end[lane] = t + dur
        lane_head[lane] = t
        if dur:
            hold_ends.append(t + dur)

        if chord[i]:
            other = [
                ln
                for ln in range(LANES)
                if ln != lane
                and hand(ln) != hand(lane)
                and free(ln, t)
                and t - lane_head[ln] >= jack_ms
            ]
            if other:
                l2 = min(other, key=lambda ln: (abs(ln - (LANES - 1 - lane)), ln))
                notes.append(Note(t=t, lane=l2, type="tap", dur=0))
                lane_end[l2] = t
                lane_head[l2] = t
        prev_lane, prev_t = lane, t

    notes.sort(key=lambda n: (n.t, n.lane))
    return notes
