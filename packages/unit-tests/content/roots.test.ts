// The project's roots (ADR-0052): what each published page and prefab needs of the code — a
// page's root, the modules its server-rendered nodes reference; a prefab's blocks. The site
// isolate is composed from their union, so the rule must match the server's closure: a branch the
// browser renders (ssr: false, lazy, a foreign provider) is not named, a prefab reference is not a
// module, a fallback is.
import { describe, expect, it } from 'vitest';
import { EMPTY_ROOTS, parseRoots, referencesOfRoots, rootsEntryOf, withRootsEntry } from '../../content/src/roots';

const ROOT = '_ns_app_t_component_n_main_v_1';
const HEADING = '_ns_ui_t_component_n_heading_v_1';
const TEXT = '_ns_ui_t_component_n_text_v_1';
const VIDEO = '_ns_ui_t_component_n_video_v_1';
const FALLBACK = '_ns_app_t_component_n_fallback_v_1';
const FRAME = '_ns_app_t_prefab_n_frame_v_live';

describe('roots of a published document', () => {
  it('a server-rendered page names its root and the modules of its tree — not the browser\'s branches, not prefabs', () => {
    const entry = rootsEntryOf('pages', {
      reference: ROOT,
      ssr: true,
      fallback: FALLBACK,
      children: [
        { id: 'a', reference: HEADING, children: [] },
        { id: 'frame', reference: FRAME, children: [{ id: 'b', reference: TEXT, children: [] }] },
        { id: 'c', reference: VIDEO, ssr: false, children: [{ id: 'd', reference: TEXT, children: [] }] },
        { id: 'e', reference: '_ns_ui_t_component_n_lazy_v_1', lazy: true, children: [] },
      ],
    });
    expect(entry).toEqual({ root: ROOT, refs: [FALLBACK, HEADING, ROOT, TEXT].sort() });
  });

  it('a page the browser renders names its root alone (the engine renders its shell) and its fallback', () => {
    expect(rootsEntryOf('pages', { reference: ROOT, fallback: FALLBACK, children: [{ id: 'a', reference: HEADING, children: [] }] }))
      .toEqual({ root: ROOT, refs: [FALLBACK] });
  });

  it('a prefab names the modules of its blocks, whatever page it lands in decides the rest', () => {
    expect(rootsEntryOf('prefabs', { root: { id: 'frame', reference: ROOT, children: [{ id: 'h', reference: HEADING, children: [] }, { id: 'o', reference: '_ns_ui_t_component_n_outlet_v_1', children: [] }] } }))
      .toEqual({ refs: [HEADING, '_ns_ui_t_component_n_outlet_v_1'].sort() });
  });
});

describe('the roots file', () => {
  it('an entry is set and removed; the union names every module once', () => {
    let file = withRootsEntry(EMPTY_ROOTS, 'pages', 'home', { root: ROOT, refs: [HEADING] });
    file = withRootsEntry(file, 'pages', 'about', { root: ROOT, refs: [TEXT, HEADING] });
    file = withRootsEntry(file, 'prefabs', 'frame', { refs: [VIDEO] });
    expect(referencesOfRoots(file)).toEqual([HEADING, ROOT, TEXT, VIDEO].sort());
    file = withRootsEntry(file, 'pages', 'about', null);
    expect(referencesOfRoots(file)).toEqual([HEADING, ROOT, VIDEO].sort());
    expect(Object.keys(file.pages)).toEqual(['home']);
  });

  it('a malformed file is read as what it can say, never as a failure', () => {
    expect(parseRoots(null)).toEqual(EMPTY_ROOTS);
    expect(parseRoots({ pages: { x: { refs: [HEADING, 'nonsense', 3] }, y: 'bad' }, prefabs: 5 }))
      .toEqual({ v: 1, pages: { x: { refs: [HEADING] } }, prefabs: {} });
  });
});
