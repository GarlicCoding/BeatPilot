// Keyboard shortcut mapping for the editor. Pure so it can be tested and listed in the help panel.

export type EditorAction =
  | 'undo' | 'redo' | 'delete' | 'selectAll' | 'deselect' | 'copy' | 'paste' | 'duplicate'
  | 'nudgeLater' | 'nudgeEarlier' | 'laneLeft' | 'laneRight'
  | 'toggleType' | 'mirror' | 'quantize'
  | 'playPause' | 'stop' | 'zoomIn' | 'zoomOut'
  | 'snapFiner' | 'snapCoarser' | 'toggleSnap' | 'save';

export interface KeyLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

/** Map a key event to an editor action, or null. Ctrl and Cmd are equivalent. */
export function actionForKey(e: KeyLike): EditorAction | null {
  const mod = !!(e.ctrlKey || e.metaKey);
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (mod) {
    switch (k) {
      case 'z': return e.shiftKey ? 'redo' : 'undo';
      case 'y': return 'redo';
      case 'a': return 'selectAll';
      case 'c': return 'copy';
      case 'v': return 'paste';
      case 'd': return 'duplicate';
      case 's': return 'save';
      default: return null;
    }
  }
  switch (k) {
    case 'Delete': case 'Backspace': return 'delete';
    case 'Escape': return 'deselect';
    case 'ArrowUp': return 'nudgeLater';
    case 'ArrowDown': return 'nudgeEarlier';
    case 'ArrowLeft': return 'laneLeft';
    case 'ArrowRight': return 'laneRight';
    case ' ': return 'playPause';
    case 'Enter': return 'stop';
    case 't': return 'toggleType';
    case 'm': return 'mirror';
    case 'q': return 'quantize';
    case 's': return 'toggleSnap';
    case '+': case '=': return 'zoomIn';
    case '-': case '_': return 'zoomOut';
    case ']': return 'snapFiner';
    case '[': return 'snapCoarser';
    default: return null;
  }
}

/** Shortcut list for the help panel. */
export const SHORTCUT_HELP: readonly [string, string][] = [
  ['Click lane', 'Add tap'],
  ['Drag on lane', 'Create hold'],
  ['Drag note', 'Move (snapped)'],
  ['Drag hold top', 'Resize hold'],
  ['Shift+drag', 'Box select'],
  ['Right-click / Del', 'Delete'],
  ['Alt (while dragging)', 'No snap'],
  ['Wheel / Ctrl+wheel', 'Scroll / zoom'],
  ['Click ruler', 'Set cursor'],
  ['Space / Enter', 'Play-pause / stop'],
  ['↑ ↓ / ← →', 'Nudge time / lane'],
  ['T / M / Q', 'Tap↔hold / mirror / quantize'],
  ['[ ] / S', 'Snap coarser-finer / snap on-off'],
  ['Ctrl+Z / Ctrl+Y', 'Undo / redo'],
  ['Ctrl+C / V / D', 'Copy / paste at cursor / duplicate'],
];
