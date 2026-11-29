import { tileHostsOf, StoreConnectors, publicBaseOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { ssrFullIdOf } from '../router/closure';
import { previewTokenFromRequest } from '../internal/httpHelpers';
import { parsePreviewToken, previewDocPath } from '../previewToken';
import { draftSourceOf, overlayOf, overridesOf } from '../previewOverride';
import type { IPreviewOverride } from '../previewOverride';
import { tileDescriptorsOf, fullGraphOf } from '../scriptEntries';
import type { ITileDescriptor, TTileDescriptors } from '../scriptEntries';
import type { IFactoryTileDescriptor } from '../siteComposition';
import { descriptorOffers } from '../siteEndpoints';
import { mergeTileHosts } from '../tileHosts';
import { toolLeadOf } from '../versionAlignment';

async function readSourceCatalog(manager: StoreConnectors, source: string, store: 'public-code' | 'private-code'): Promise<ITileDescriptor[] | null> {
  const handle = manager.pickIn(source, store, 'get');
  if (!handle) return [];
  try {
    const res = await handle.get('modules.json');
    if (res.ok) {
      const parsed: unknown = await res.json();
      return Array.isArray(parsed) ? parsed as ITileDescriptor[] : null;
    }
    await res.body?.cancel();
    return res.status === 404 ? [] : null;
  } catch {
    // fallback: unreachable code store returns null so caller serves previous catalog rather than caching empty
    return null;
  }
}

/** Reads and merges every tile host's public and private catalogs, applying any preview draft overlays. */
export async function mergeSiteCatalogs(options: {
  readonly manager: StoreConnectors;
  readonly registry: readonly IStoreConnector[];
  readonly selector: string;
  readonly override: IPreviewOverride | null;
}): Promise<{ readonly snap: IFactoryTileDescriptor; readonly incompleteOverlay: boolean } | null> {
  const { manager, registry, selector, override } = options;
  const draftOf = new Map((override?.rules ?? []).map((rule) => [draftSourceOf(rule.namespace, rule.draft), rule]));
  const sources = tileHostsOf(registry);
  const parts = await Promise.all(sources.map(async (key): Promise<{ key: string; public: ITileDescriptor[] | null; private: ITileDescriptor[] | null; over?: string }> => {
    const [pub, priv] = await Promise.all([readSourceCatalog(manager, key, 'public-code'), readSourceCatalog(manager, key, 'private-code')]);
    const draft = draftOf.get(key);
    if (!draft || pub === null || priv === null) return { key, public: pub, private: priv };
    return { key, ...overlayOf(override!, draft.namespace, draft.draft, { public: pub, private: priv }), over: draft.namespace };
  }));
  if (parts.some((part) => part.public === null || part.private === null)) return null;
  const merged = mergeTileHosts(parts.map((part) => ({ key: part.key, public: part.public!, private: part.private!, ...(part.over ? { over: part.over } : {}) })));
  for (const warning of merged.warnings) console.warn(`[mosetta factory gate] ${selector}: ${warning}`);
  const catalog = tileDescriptorsOf(merged.public.entities);
  const overlays = parts.filter((part) => part.over);
  const snap: IFactoryTileDescriptor = {
    entities: merged.public.entities,
    catalog,
    graph: fullGraphOf(catalog),
    sources: sources.map((key) => ({ key, publicBase: publicBaseOf(registry, key), ...(draftOf.has(key) ? { overlay: true } : {}) })),
    privateTileHostOf: merged.private.tileHostOf,
    privateCatalog: tileDescriptorsOf(merged.private.entities),
    offers: new Map(merged.private.entities.flatMap((entity) => {
      const offers = descriptorOffers(entity);
      return offers ? [[entity.id, offers] as const] : [];
    })),
    ...(override ? { overrides: overridesOf(overlays.map((part) => ({ public: part.public! }))) } : {}),
  };
  return { snap, incompleteOverlay: overlays.some((part) => !part.public!.length) };
}

/** Reads per-draft palette override rules from the previewed page draft document, if present. */
export async function readDraftOverrides(request: Request, manager: StoreConnectors): Promise<string | null> {
  const reads = request.method === 'GET' || request.method === 'HEAD';
  const token = reads ? new URL(request.url).searchParams.get('previewToken') : previewTokenFromRequest(request);
  const target = token ? parsePreviewToken(token) : null;
  if (!target || target.kind !== 'pages' || target.rev !== undefined) return null;
  const content = manager.pick('content', 'get');
  if (!content) return null;
  try {
    const res = await content.get(previewDocPath(target));
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const doc = await res.json() as { previewOverride?: unknown };
    return typeof doc.previewOverride === 'string' && doc.previewOverride ? doc.previewOverride : null;
  } catch {
    // fallback: unreadable draft document means no page-level override rules
    return null;
  }
}

/** Resolves the SSR engine facet of a previewed draft's root node. */
export async function readPreviewRootRenderer(manager: StoreConnectors, url: URL, catalog: TTileDescriptors): Promise<string | null> {
  const target = parsePreviewToken(url.searchParams.get('previewToken') ?? '');
  const get = manager.pick('content', 'get');
  if (!target || !get) return null;
  try {
    const res = await get.get(previewDocPath(target));
    if (!res.ok) return null;
    const doc = (await res.json()) as { reference?: unknown; root?: { reference?: unknown } };
    return ssrFullIdOf(toolLeadOf(catalog)(target.kind === 'prefabs' ? doc.root?.reference : doc.reference));
  } catch {
    // fallback: unreadable preview document resolves to no engine override
    return null;
  }
}
