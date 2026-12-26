// The project's roots: what each published page and prefab needs of the code — a
// page's root, the modules its server-rendered nodes reference; a prefab's blocks. The site
// isolate is composed from their union, so the rule must match the server's closure: a branch the
// browser renders (ssr: false, lazy, a foreign provider) is not named, a prefab reference is not a
// module, a fallback is.
import { describe, expect, it } from 'vitest';
import { EMPTY_ROOTS, isEntryTransitivelyPrivate, parseRoots, referencesOfRoots, rootsEntryOf, withRootsEntry } from '../src/roots';

const ROOT = 'app@1.0.0/main/component';
const HEADING = '@acme/ui@1.0.0/heading/component';
const TEXT = '@acme/ui@1.0.0/text/component';
const VIDEO = '@acme/ui@1.0.0/media/video/component';
const FALLBACK = 'app@1.0.0/fallback/component';
const FRAME = 'app@live/frame/prefab';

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
        { id: 'e', reference: '@acme/ui@1.0.0/lazy/component', lazy: true, children: [] },
      ],
    });
    expect(entry).toEqual({ root: ROOT, refs: [FALLBACK, HEADING, ROOT, TEXT].sort(), prefabs: [FRAME] });
  });

  it('a page the browser renders names its root alone (the engine renders its shell) and its fallback', () => {
    expect(rootsEntryOf('pages', { reference: ROOT, fallback: FALLBACK, children: [{ id: 'a', reference: HEADING, children: [] }] }))
      .toEqual({ root: ROOT, refs: [FALLBACK] });
  });

  it('a prefab names the modules of its blocks, whatever page it lands in decides the rest', () => {
    expect(rootsEntryOf('prefabs', { root: { id: 'frame', reference: ROOT, children: [{ id: 'h', reference: HEADING, children: [] }, { id: 'o', reference: '@acme/ui@1.0.0/outlet/component', children: [] }] } }))
      .toEqual({ refs: [HEADING, '@acme/ui@1.0.0/outlet/component'].sort() });
  });

  it('propagates private: true through nested prefabs and detects transitive prefab privacy cycle-safely', () => {
    const nested = rootsEntryOf('prefabs', {
      root: { id: 'outer', reference: ROOT, children: [{ id: 'f', reference: FRAME, children: [] }] },
    }, { privatePrefabs: new Set(['frame']) });
    expect(nested).toEqual({ refs: [], prefabs: [FRAME], private: true });

    const prefabs = {
      outer: { refs: [], prefabs: ['site@live/inner/prefab'] },
      inner: { refs: [], private: true },
      cycleA: { refs: [], prefabs: ['site@live/cycleB/prefab'] },
      cycleB: { refs: [], prefabs: ['site@live/cycleA/prefab'] },
    };
    expect(isEntryTransitivelyPrivate({ refs: [], prefabs: ['site@live/outer/prefab'] }, prefabs, { namespace: 'site' })).toBe(true);
    expect(isEntryTransitivelyPrivate({ refs: ['site/outer/prefab'] }, prefabs, { namespace: 'site' })).toBe(true);
    expect(isEntryTransitivelyPrivate({ refs: [], prefabs: ['site@live/cycleA/prefab'] }, prefabs, { namespace: 'site' })).toBe(false);
    expect(isEntryTransitivelyPrivate({ refs: [], prefabs: ['other@live/inner/prefab'] }, prefabs, { namespace: 'site' })).toBe(false);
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
