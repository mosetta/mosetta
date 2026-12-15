import type { IPageDoc } from '@mosetta/content';
import { IdentityError } from '@mosetta/identity';
import type { IStoreCapability } from '@mosetta/stores';
import type { IContentEntityRecord } from '@mosetta/tenancy';
import type { ISystemPageEntry } from './systemPageBundle';

const historical = new Set(['cli', 'tokens', 'workbenchTelemetry', 'workbenchTelemetryCatalog', 'workbenchTelemetryEvents', 'workbenchTelemetryMetrics']);
const oldRoot = /^@mosetta\/cabinet@\d+\.\d+\.\d+\/main(?:\/component)?$/;

// Older installations retain routes which no longer ship in the platform bundle.
// Even an unused route contributes to the default SSR engine. Move just the renderer
// and fallback, preserving the document, lock, drafts and version history.
export async function platformRendererChanges(
  ...[pages, entries, store, version]: [readonly IContentEntityRecord[], readonly ISystemPageEntry[], IStoreCapability, string]
): Promise<ISystemPageEntry[]> {
  const candidates = pages.filter((page) => historical.has(page.name) && !page.deleted && !page.paletteOrigin
    && !entries.some((entry) => entry.kind === 'pages' && entry.name === page.name));
  const changes = candidates.flatMap((page) => {
    const live = page.versions.find((release) => release.rev === page.liveRev);
    return live?.rootsEntry?.root && oldRoot.test(live.rootsEntry.root) ? [{ page, live }] : [];
  });
  return Promise.all(changes.map(async ({ page, live }): Promise<ISystemPageEntry> => {
    const response = await store.get(live.blobKey);
    if (!response.ok) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const doc = await response.json() as IPageDoc;
    if (doc.reference !== live.rootsEntry?.root || doc.pattern !== live.pattern) throw new IdentityError('INVALID_CONFIG');
    const root = '@mosetta/platform@' + version;
    const fallback = doc.fallback?.replace(/^@mosetta\/cabinet@\d+\.\d+\.\d+\/fallback(?:\/component)?$/, root + '/fallback');
    return { name: page.name, kind: 'pages', locked: page.locked, document: {
      ...doc, reference: root + '/main', ...(fallback ? { fallback } : {}),
    } };
  }));
}
