// Verifies the client-only InMemoryEditorBackend powering @mosetta/editor/embedded:
// catalog listing, draft loading/saving, revision publishing with onPublish callback, and reset.
import { describe, expect, it, vi } from 'vitest';
import type { IPageDoc } from '../../content/src/model';
import { InMemoryEditorBackend, embeddedTileRef } from '../../editor/src/embedded';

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
});
