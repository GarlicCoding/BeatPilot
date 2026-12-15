// Title / landing header: one-line pitch, chart editor link, language toggle and GitHub link.
import { getLocale, LOCALES, setLocale, t } from '../i18n';
import { Disposer, h, mountInto } from './dom';

export interface HeaderOptions {
  /** Repository URL; defaults to a placeholder until the repo is public. */
  githubUrl?: string;
  /** Chart editor page; default "./editor.html". Pass null to hide the link. */
  editorUrl?: string | null;
  /** Show the EN/KO language toggle (default true). */
  showLocaleToggle?: boolean;
}

export const DEFAULT_GITHUB_URL = 'https://github.com/GarlicCoding/BeatPilot';
export const DEFAULT_EDITOR_URL = './editor.html';

/**
 * EN/KO toggle: one button per locale (aria-pressed marks the active one). Clicking calls
 * setLocale(), which persists the choice; the app remounts its screen via onLocaleChange.
 */
export function createLocaleToggle(d?: Disposer): HTMLElement {
  const current = getLocale();
  const group = h('div', { class: 'bp-locale', role: 'group', 'aria-label': t('locale.label') });
  for (const loc of LOCALES) {
    const b = h(
      'button',
      {
        type: 'button',
        class: 'bp-locale-btn',
        lang: loc,
        'data-locale': loc,
        'aria-pressed': String(loc === current),
        'aria-label': t(`locale.${loc}` as const),
      },
      loc.toUpperCase(),
    );
    const pick = () => {
      if (getLocale() !== loc) setLocale(loc);
    };
    if (d) d.listen(b, 'click', pick);
    else b.addEventListener('click', pick);
    group.append(b);
  }
  return group;
}

/** Build the header element (not mounted). Useful when composing with other screens. */
export function createHeader(opts: HeaderOptions = {}, d?: Disposer): HTMLElement {
  const url = opts.githubUrl ?? DEFAULT_GITHUB_URL;
  const editorUrl = opts.editorUrl === undefined ? DEFAULT_EDITOR_URL : opts.editorUrl;
  return h(
    'header',
    { class: 'bp-header', role: 'banner' },
    h(
      'h1',
      { class: 'bp-logo' },
      h('span', { class: 'bp-logo-beat' }, 'Beat'),
      h('span', { class: 'bp-logo-pilot' }, 'Pilot'),
    ),
    h('p', { class: 'bp-tagline' }, t('header.tagline')),
    h(
      'nav',
      { class: 'bp-header-nav' },
      editorUrl ? h('a', { class: 'bp-btn bp-btn-ghost bp-editor-link', href: editorUrl }, t('header.editor')) : null,
      opts.showLocaleToggle === false ? null : createLocaleToggle(d),
      h(
        'a',
        {
          class: 'bp-btn bp-btn-ghost bp-github',
          href: url,
          target: '_blank',
          rel: 'noopener noreferrer',
          'aria-label': t('header.githubAria'),
        },
        t('header.github'),
      ),
    ),
  );
}

export function mountHeader(root: HTMLElement, opts: HeaderOptions = {}): () => void {
  const d = new Disposer();
  return mountInto(root, createHeader(opts, d), d);
}
