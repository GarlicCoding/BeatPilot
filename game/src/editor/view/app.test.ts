/// <reference types="vite/client" />
// DOM smoke test of the editor shell (jsdom has no canvas 2D context; drawing is skipped).
import html from '../../../editor.html?raw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DRAFT_KEY } from '../model/storage';
import { EditorApp } from './app';

function mount(): EditorApp {
  const body = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>')).replace(/<script[\s\S]*?<\/script>/g, '');
  document.body.innerHTML = body;
  return new EditorApp();
}

describe('EditorApp (DOM)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders panels, edits meta through the form and autosaves a draft', () => {
    const app = mount();
    expect(document.querySelector('#ed-val-h')?.textContent).toMatch(/1 error/);
    expect(document.querySelectorAll('#ed-snap option').length).toBeGreaterThanOrEqual(4);
    const title = document.querySelector<HTMLInputElement>('#meta-title')!;
    title.value = 'Neon Test';
    title.dispatchEvent(new Event('input'));
    expect(app.editor.meta.title).toBe('Neon Test');
    vi.advanceTimersByTime(1000);
    expect(JSON.parse(localStorage.getItem(DRAFT_KEY)!).chart.meta.title).toBe('Neon Test');
  });

  it('keyboard shortcuts drive the model; typing in fields is left alone', () => {
    const app = mount();
    app.editor.addTap(500, 1);
    expect(document.querySelector('#ed-val-h')?.textContent).toMatch(/valid/);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true }));
    expect(app.editor.notes).toHaveLength(0);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true }));
    expect(app.editor.notes).toHaveLength(1);
    app.editor.selectAll();
    const title = document.querySelector<HTMLInputElement>('#meta-title')!;
    title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    expect(app.editor.notes).toHaveLength(1);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete' }));
    expect(app.editor.notes).toHaveLength(0);
  });

  it('refuses to export an invalid chart and restores drafts on reload', () => {
    let app = mount();
    document.querySelector<HTMLButtonElement>('#ed-export')!.click();
    expect(document.querySelector('#ed-status')?.textContent).toMatch(/Cannot export yet/);
    app.editor.addTap(1000, 2);
    vi.advanceTimersByTime(1000);
    app = mount();
    expect(app.editor.toChart().notes).toEqual([{ t: 1000, lane: 2, type: 'tap' }]);
    expect(document.querySelector('#ed-status')?.textContent).toMatch(/Draft restored/);
  });

  it('runs the difficulty sweep for valid charts only', () => {
    const app = mount();
    const sweep = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Difficulty sweep')!;
    sweep.click();
    expect(document.querySelector('.ed-result')?.textContent).toMatch(/Fix the validation errors/);
    app.editor.addTap(500, 0);
    app.editor.addTap(1000, 1);
    sweep.click();
    expect(document.querySelectorAll('.ed-table tbody tr')).toHaveLength(5);
  });
});
