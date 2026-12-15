// Public entry point of the renderer module (G4).
export * from './geometry';
export { PlayfieldRenderer, buildNoteDrawList, clipRectY, notesEndMs, pressedHighlights } from './playfield';
export type { RenderFrame, RendererOptions, NoteDrawList } from './playfield';
export { drawHud, formatScore, formatAccuracy } from './hud';
export type { HudData } from './hud';
export { drawKeycaps, drawHitFlashes, drawJudgmentPopup } from './effects';
export { JUDGMENT_COLORS } from './theme';
