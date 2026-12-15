import { describe, expect, it, vi } from 'vitest';
import { platformRendererChanges } from '../../host-platform/src/authorities/content/platformRendererMigration';

type TStore = Parameters<typeof platformRendererChanges>[2];
type TPage = Parameters<typeof platformRendererChanges>[0][number];

const legacy = '@mosetta/cabinet@0.0.75/main/component';
const doc = {
  id: 'tokens', reference: legacy, pattern: '/tokens', fallback: '@mosetta/cabinet@0.0.75/fallback',
  settings: { title: 'Tokens' }, children: [{ id: 'custom', reference: '@example/site@1.2.3/view', children: [] }],
};

function existing(name: string, root = legacy): TPage {
  return {
    name, kind: 'pages', liveRev: 3, locked: true,
    versions: [{ rev: 3, blobKey: 'live', pattern: '/tokens', rootsEntry: { root } }],
  } as unknown as TPage;
}

describe('platform renderer migration', () => {
  it('updates only the retired dashboard renderer and preserves the route, lock and custom blocks', async () => {
    const get = vi.fn(() => Promise.resolve(Response.json(doc)));
    const store = { get } as unknown as TStore;
    const pages = [existing('tokens'), existing('cli', '@example/site@1.2.3/main'), existing('custom'),
      { ...existing('workbenchTelemetry'), deleted: true }];
    const changes = await platformRendererChanges(pages, [], store, '0.0.78');
    expect(get).toHaveBeenCalledExactlyOnceWith('live');
    expect(changes).toEqual([{ name: 'tokens', kind: 'pages', locked: true, document: {
      ...doc, reference: '@mosetta/platform@0.0.78/main', fallback: '@mosetta/platform@0.0.78/fallback',
    } }]);
    expect(await platformRendererChanges(pages, changes, store, '0.0.78')).toEqual([]);
    expect(await platformRendererChanges([existing('tokens', '@mosetta/platform@0.0.78/main')], [], store, '0.0.78')).toEqual([]);
  });

  it('refuses to rewrite a missing or inconsistent live document', async () => {
    for (const response of [new Response(null, { status: 404 }), Response.json({ ...doc, pattern: '/local' })]) {
      const store = { get: () => Promise.resolve(response) } as unknown as TStore;
      await expect(platformRendererChanges([existing('tokens')], [], store, '0.0.78')).rejects.toThrow();
    }
  });
});
