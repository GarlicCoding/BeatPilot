import { describe, expect, it } from 'vitest';
import { SHORTCUT_HELP, actionForKey } from './shortcuts';

describe('actionForKey', () => {
  it('maps modifier shortcuts (Ctrl and Cmd alike)', () => {
    expect(actionForKey({ key: 'z', ctrlKey: true })).toBe('undo');
    expect(actionForKey({ key: 'Z', metaKey: true, shiftKey: true })).toBe('redo');
    expect(actionForKey({ key: 'y', ctrlKey: true })).toBe('redo');
    expect(actionForKey({ key: 'a', ctrlKey: true })).toBe('selectAll');
    expect(actionForKey({ key: 'c', metaKey: true })).toBe('copy');
    expect(actionForKey({ key: 'v', ctrlKey: true })).toBe('paste');
    expect(actionForKey({ key: 'd', ctrlKey: true })).toBe('duplicate');
    expect(actionForKey({ key: 's', ctrlKey: true })).toBe('save');
    expect(actionForKey({ key: 'x', ctrlKey: true })).toBeNull();
  });

  it('maps plain keys', () => {
    const cases: [string, string][] = [
      ['Delete', 'delete'], ['Backspace', 'delete'], ['Escape', 'deselect'],
      ['ArrowUp', 'nudgeLater'], ['ArrowDown', 'nudgeEarlier'], ['ArrowLeft', 'laneLeft'], ['ArrowRight', 'laneRight'],
      [' ', 'playPause'], ['Enter', 'stop'], ['T', 'toggleType'], ['m', 'mirror'], ['q', 'quantize'], ['s', 'toggleSnap'],
      ['+', 'zoomIn'], ['=', 'zoomIn'], ['-', 'zoomOut'], [']', 'snapFiner'], ['[', 'snapCoarser'],
    ];
    for (const [key, action] of cases) expect(actionForKey({ key })).toBe(action);
    expect(actionForKey({ key: 'k' })).toBeNull();
  });

  it('has help entries', () => {
    expect(SHORTCUT_HELP.length).toBeGreaterThan(5);
  });
});
