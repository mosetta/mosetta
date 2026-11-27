// Verifies the client-only InMemoryEditorBackend powering @mosetta/editor/embedded:
// catalog listing, draft loading/saving, revision publishing with onPublish callback, and reset.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { IPageDoc } from '../../content/src/model';
import { InMemoryEditorBackend, detectEmbeddedEditorVersion, embeddedTileRef } from '../../editor/src/embedded';

const INITIAL_DOC: IPageDoc = {
  id: 'home',
  reference: embeddedTileRef('landing', 'ask', '0.0.6'),
  pattern: '/',
  children: [
    {
      id: 'ld-ask',
      reference: embeddedTileRef('landing', 'ask', '0.0.6'),
      settings: { title: 'Original title' },
      children: [],
    },
  ],
};

function call(backend: InMemoryEditorBackend, actionName: string, input: Record<string, unknown> = {}) {
  return backend.executeServerAction<Record<string, unknown>>({
    request: { fullId: '_ns_mosetta-editor_t_server_n_content_v_0_0_89', actionName, input },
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

  it('detects the live host editor version from the SSR envelope or stylesheets and matches package.json fallback', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(resolve(here, '../../editor/package.json'), 'utf8')) as { version: string };
    expect(detectEmbeddedEditorVersion(null)).toBe(pkg.version);

    const envelopeDoc = {
      getElementById: (id: string) => (id === 'pageContent'
        ? { textContent: '{"fallback":"_ns_mosetta-editor_t_component_n_hostFallback_v_0_0_95"}' }
        : null),
      querySelectorAll: () => [],
    } as unknown as Document;
    expect(detectEmbeddedEditorVersion(envelopeDoc)).toBe('0.0.95');

    const linkDoc = {
      getElementById: () => null,
      querySelectorAll: () => [
        {
          getAttribute: () => 'https://code.mosetta.org/palettes/landing/modules/_ns_package_t_package_n_a_mosetta_editor_src_embedded_embeddedEditor.css_v_0_1_2/file.css',
        },
      ],
    } as unknown as Document;
    expect(detectEmbeddedEditorVersion(linkDoc)).toBe('0.1.2');
  });

  it('gives dark studio overrides higher specificity than dynamically-loaded scoped editor tile CSS', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(resolve(here, '../../editor/src/embedded/embeddedEditor.css'), 'utf8');
    // Every dark rule inside the embedded editor must use the triple-compound prefix (0,3,0+)
    // so it beats later-inserted `._ns_mosetta-editor_* .<class>` (0,2,0) rules.
    const weakDarkSelector = /^\.mosetta-embedded-editor--dark\s/m;
    expect(css).not.toMatch(weakDarkSelector);
    expect(css).toContain('.mosetta-embedded-editor.mosetta-embedded-editor--dark[data-embedded-theme="dark"] .canvas-view__bar');
    expect(css).toContain('.mosetta-embedded-editor.mosetta-embedded-editor--dark[data-embedded-theme="dark"] .tree-view__node--selected');
    expect(css).toContain('.mosetta-embedded-editor.mosetta-embedded-editor--dark[data-embedded-theme="dark"] .canvas-view__settings');
    expect(css).toContain('[data-mosetta-embedded-theme="dark"][data-mosetta-embedded-theme] .publish-modal');
    expect(css).toContain('--canvas-foot: 0px;');
  });
});
