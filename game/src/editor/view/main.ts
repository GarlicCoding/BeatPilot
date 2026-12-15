// Entry point of editor.html (in-browser chart editor).
import './editor.css';
import { EditorApp } from './app';

try {
  const app = new EditorApp();
  // Exposed for debugging from the browser console.
  (window as unknown as { beatpilotEditor?: EditorApp }).beatpilotEditor = app;
} catch (e) {
  const p = document.createElement('p');
  p.style.cssText = 'color:#ff4d6d;padding:24px;font-family:system-ui';
  p.textContent = `The chart editor failed to start: ${(e as Error).message}`;
  document.body.prepend(p);
  throw e;
}
