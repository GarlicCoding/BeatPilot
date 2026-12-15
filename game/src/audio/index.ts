// Public entry point of the audio module (G6).
export { SynthSong, playHitSound, playEvent, LOOKAHEAD_S, TICK_MS, LATE_TOLERANCE_S } from './synth';
export type { SynthSongOptions } from './synth';
export {
  buildSongEvents, songContext, laneMidi, chordDegreeAt, midiToFreq, mulberry32, hashString,
  firstEventAtOrAfter, STYLES, DEFAULT_STYLE,
} from './music';
export type { SongEvent, Voice, Wave, StyleDef, SongContext } from './music';
