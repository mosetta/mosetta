// Verifies the client-only InMemoryEditorBackend powering @mosetta/editor/embedded:
// catalog listing, draft loading/saving, revision publishing with onPublish callback, and reset.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { IPageDoc } from '@mosetta/content';
import {
  EmbeddedEditorRuntime,
  InMemoryEditorBackend,
} from '../src/embedded';

const INITIAL_DOC: IPageDoc = {
  id: 'home',
  reference: EmbeddedEditorRuntime.tileRef('landing', 'ask', '0.0.6'),
  pattern: '/',
  children: [
    {
      id: 'ld-ask',
      reference: EmbeddedEditorRuntime.tileRef('landing', 'ask', '0.0.6'),
      settings: { title: 'Original title' },
      children: [],
    },
  ],
};

function call(backend: InMemoryEditorBackend, actionName: string, input: Record<string, unknown> = {}) {
  return backend.executeServerAction<Record<string, unknown>>({
    request: { fullId: '@mosetta/editor@0.0.89/content/server', actionName, input },
    requestHash: `${actionName}:hash`,
  });
}

describe('InMemoryEditorBackend', () => {
  it('loads the initial draft, saves edits, publishes to the next revision, and resets cleanly', async () => {
    const onPublish = vi.fn();
    const backend = new InMemoryEditorBackend({
      initialDoc: INITIAL_DOC,
      catalog: [],
      distributions: [],
      onPublish,
    });

    const loaded = await call(backend, 'loadPageDraft', { name: 'home', draftId: backend.initialDraftId });
    expect(loaded.error).toBeUndefined();
    expect(loaded.output).toMatchObject({ ok: true, draft: { draftId: backend.initialDraftId, seq: 1 } });

    const editedDoc: IPageDoc = {
      ...INITIAL_DOC,
      children: [{ ...INITIAL_DOC.children[0], settings: { title: 'Edited live title' } }],
    };
    const saved = await call(backend, 'savePageDraft', {
      name: 'home',
      draftId: backend.initialDraftId,
      page: editedDoc,
    });
    expect(saved.output).toEqual({ ok: true, warnings: [] });

    const published = await call(backend, 'publishPage', {
      name: 'home',
      draftId: backend.initialDraftId,
      title: 'Live landing edit',
    });
    expect(published.output).toEqual({ ok: true, live: 2 });
    expect(onPublish).toHaveBeenCalledTimes(1);
    const [publishedDoc, publishedRev] = onPublish.mock.calls[0] as [IPageDoc, number];
    expect(publishedRev).toBe(2);
    expect(publishedDoc.children[0].settings).toEqual({ title: 'Edited live title' });

    backend.reset(INITIAL_DOC);
    expect(backend.getLiveDoc().children[0].settings).toEqual({ title: 'Original title' });
  });

  it('supports listing pages/components, creating/forking/discarding drafts, and static responses', async () => {
    const backend = new InMemoryEditorBackend({
      initialDoc: INITIAL_DOC,
      catalog: [],
      distributions: [],
    });

    const listed = await call(backend, 'listPages');
    expect(listed.output).toMatchObject({ ok: true, pages: [{ name: 'home' }] });

    const created = await call(backend, 'createPageDraft', { fromRev: 1 });
    expect(created.output).toMatchObject({ ok: true, draftId: 'demo-draft-2' });

    const forked = await call(backend, 'forkPageDraft', { page: INITIAL_DOC });
    expect(forked.output).toMatchObject({ ok: true, draftId: 'demo-draft-3' });

    const discarded = await call(backend, 'discardPageDraft', { draftId: 'demo-draft-3' });
    expect(discarded.output).toEqual({ ok: true });

    const cfg = await call(backend, 'projectConfig');
    expect(cfg.output).toEqual({ ok: true, config: {} });

    const missingSave = await call(backend, 'savePageDraft', { draftId: backend.initialDraftId });
    expect(missingSave.output).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
  });

  it('detects the live host editor version from the SSR envelope or stylesheets and matches package.json fallback', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(resolve(here, '../package.json'), 'utf8')) as { version: string };
    expect(EmbeddedEditorRuntime.detectVersion(null)).toBe(pkg.version);
    expect(EmbeddedEditorRuntime.tileRef('landing', 'ask', '0.0.6')).toBe('landing@0.0.6/ask');

    const envelopeDoc = {
      getElementById: (id: string) => (id === 'pageContent'
        ? { textContent: '{"fallback":"@mosetta/editor@0.0.95/hostFallback"}' }
        : null),
      querySelectorAll: () => [],
    } as unknown as Document;
    expect(EmbeddedEditorRuntime.detectVersion(envelopeDoc)).toBe('0.0.95');

    const linkDoc = {
      getElementById: () => null,
      querySelectorAll: () => [
        {
          getAttribute: () => 'https://code.mosetta.org/palettes/landing/deps/@mosetta/editor@0.1.2/embedded.css',
        },
      ],
    } as unknown as Document;
    expect(EmbeddedEditorRuntime.detectVersion(linkDoc)).toBe('0.1.2');

    const depInPageContentDoc = {
      getElementById: (id: string) => (id === 'pageContent'
        ? { textContent: '{"deps":["deps/@mosetta/editor@0.1.2-rc.1/editor@0.1.2-rc.1.js"]}' }
        : null),
      querySelectorAll: () => [
        {
          getAttribute: (attr: string) => (attr === 'href' ? 'https://code.test/@mosetta/editor@0.2.3/canvas/canvas.styles.css' : null),
        },
      ],
    } as unknown as Document;
    expect(EmbeddedEditorRuntime.detectVersion(depInPageContentDoc)).toBe('0.2.3');

    const onlyDepInPageContentDoc = {
      getElementById: (id: string) => (id === 'pageContent'
        ? { textContent: '{"deps":["deps/@mosetta/editor@0.1.2-rc.1/editor@0.1.2-rc.1.js"]}' }
        : null),
      querySelectorAll: () => [],
    } as unknown as Document;
    expect(EmbeddedEditorRuntime.detectVersion(onlyDepInPageContentDoc)).toBe(pkg.version);
  });

  it('gives dark studio overrides higher specificity than dynamically-loaded scoped editor tile CSS', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(resolve(here, '../src/embedded/embeddedEditor.css'), 'utf8');
    // Every dark rule inside the embedded editor must use the triple-compound prefix (0,3,0+)
    // so it beats later-inserted `.m-<slug>-<hash> .<class>` (0,2,0) rules.
    const weakDarkSelector = /^\.mosetta-embedded-editor--dark\s/m;
    expect(css).not.toMatch(weakDarkSelector);
    expect(css).toContain('.mosetta-embedded-editor.mosetta-embedded-editor--dark[data-embedded-theme="dark"] .canvas-view__bar');
    expect(css).toContain('.mosetta-embedded-editor.mosetta-embedded-editor--dark[data-embedded-theme="dark"] .tree-view__node--selected');
    expect(css).toContain('.mosetta-embedded-editor.mosetta-embedded-editor--dark[data-embedded-theme="dark"] .canvas-view__settings');
    expect(css).toContain('[data-mosetta-embedded-theme="dark"][data-mosetta-embedded-theme] .publish-modal');
    expect(css).toContain('--canvas-foot: 0px;');
  });
});
