// Public entry for the UI screens (G7). Each mount* replaces root's content and
// returns an idempotent unmount() that removes the DOM and all listeners.
export { createHeader, mountHeader, DEFAULT_GITHUB_URL } from './header';
export type { HeaderOptions } from './header';
export { mountSongSelect, levelTier } from './songSelect';
export type { SongEntry, PlayMode, SongSelectOptions } from './songSelect';
export {
  mountResult,
  formatScore,
  formatAccuracy,
  formatSignedMs,
  eligibleOffsetAdjust,
  OFFSET_SUGGESTION_MIN_HITS,
  OFFSET_SUGGESTION_MIN_MS,
} from './result';
export type { ResultData, ResultOptions, OffsetSuggestion } from './result';
export { mountSettings, rebindKey, SETTINGS_LIMITS, SLIDER_STEPS } from './settingsScreen';
export type { UiSettings, SettingsOptions } from './settingsScreen';
export { keyLabel } from './dom';
