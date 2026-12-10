// Lazy per-tile `<tileBase>.component.json` settings schema loader and on-demand historical ref catalog lookup.
import { useEffect, useMemo, useState } from 'react';
import { PageTreeOps, unitOf } from '@mosetta/content';
import type { ICatalogEntry, IEditingState } from '@mosetta/content';
import { useServerActionCall } from '@mosetta/react/server-action';
import { listComponentsToken } from './contentCommon';
import { disconnectedOf } from './disconnected';
import { findCatalogEntry } from './formRoot';
import { isPartId, prefabPartOf } from './prefabParts';
import type { useProjectPrefabs } from './projectPrefabs';

const settingsCache = new Map<string, Promise<Record<string, unknown> | null>>();

function fetchComponentSettings(url: string): Promise<Record<string, unknown> | null> {
  let pending = settingsCache.get(url);
  if (!pending) {
    pending = fetch(url, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        if (!res.ok) {
          await res.body?.cancel();
          return null;
        }
        const parsed = (await res.json()) as { settings?: unknown } | null;
        return parsed?.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings)
          ? (parsed.settings as Record<string, unknown>)
          : null;
      })
      .catch(() => {
        settingsCache.delete(url);
        return null;
      });
    settingsCache.set(url, pending);
  }
  return pending;
}

const isHostedTarget = (hostKnown: boolean, entry: ICatalogEntry | undefined, eligible: boolean): boolean => hostKnown && Boolean(entry?.hasEditor) && eligible;

/** Resolves the currently selected node or prefab part's reference for on-demand catalog lookups. */
export function selectedReferenceOf(
  state: IEditingState,
  treeOf: ReturnType<typeof useProjectPrefabs>['treeOf'],
): string | undefined {
  if (!state.doc || !state.selectedNodeId) return undefined;
  const node = PageTreeOps.findNode(state.doc, state.selectedNodeId);
  if (node) return node.reference;
  return isPartId(state.selectedNodeId) ? prefabPartOf(state.doc, state.selectedNodeId, treeOf)?.node.reference : undefined;
}

/** Resolves the selected tree node or prefab part together with its catalog entry and host eligibility. */
export function resolveSelectedTarget(options: {
  readonly state: IEditingState;
  readonly components: readonly ICatalogEntry[];
  readonly treeOf: ReturnType<typeof useProjectPrefabs>['treeOf'];
  readonly disabled: readonly string[];
  readonly hostKnown: boolean;
}): {
  readonly node: ReturnType<typeof PageTreeOps.findNode>;
  readonly part: ReturnType<typeof prefabPartOf>;
  readonly entry: ICatalogEntry | undefined;
  readonly reference: string | undefined;
  readonly offNamespace: string | null;
  readonly hosted: boolean;
} {
  const { state, components, treeOf, disabled, hostKnown } = options;
  if (!state.doc || !state.selectedNodeId) {
    return { node: null, part: null, entry: undefined, reference: undefined, offNamespace: null, hosted: false };
  }
  const node = PageTreeOps.findNode(state.doc, state.selectedNodeId);
  const part = !node && isPartId(state.selectedNodeId) ? prefabPartOf(state.doc, state.selectedNodeId, treeOf) : null;
  const shown = node ?? part?.node ?? null;
  if (!shown) {
    return { node, part, entry: undefined, reference: undefined, offNamespace: null, hosted: false };
  }
  const entry = findCatalogEntry(components, shown.reference);
  const isNonRoot = node !== null && node.id !== state.doc.id;
  const offNamespace = isNonRoot ? disconnectedOf(node.reference, disabled) : null;
  const hosted = isHostedTarget(hostKnown, entry, !offNamespace && (part !== null || isNonRoot));
  return { node, part, entry, reference: shown.reference, offNamespace, hosted };
}

/**
 * Loads historical version manifests via `listComponents({ refs })` when the selected block
 * references a palette version absent from the default latest-only catalog.
 */
export function useSelectedRefCatalog(options: {
  readonly components: readonly ICatalogEntry[];
  readonly catalogSettled: boolean;
  readonly selectedRef: string | undefined;
}): { readonly components: readonly ICatalogEntry[]; readonly loading: boolean; readonly failed: boolean } {
  const { components, catalogSettled, selectedRef } = options;
  const loadRef = useServerActionCall(listComponentsToken);
  const [fetched, setFetched] = useState<{
    readonly ref: string;
    readonly entries: readonly ICatalogEntry[];
    readonly failed: boolean;
  } | null>(null);
  const needsLookup = Boolean(
    catalogSettled
    && selectedRef
    && !unitOf(selectedRef)
    && !findCatalogEntry(components, selectedRef),
  );
  const settledForRef = fetched !== null && fetched.ref === selectedRef;

  useEffect(() => {
    if (!needsLookup || !selectedRef || settledForRef) return undefined;
    let alive = true;
    void loadRef({ refs: [selectedRef] }).then(
      (res) => {
        if (!alive) return;
        const entries = res.ok ? res.components : [];
        setFetched({ ref: selectedRef, entries, failed: !res.ok });
      },
      () => {
        if (alive) setFetched({ ref: selectedRef, entries: [], failed: true });
      },
    );
    return () => {
      alive = false;
    };
  }, [loadRef, needsLookup, selectedRef, settledForRef]);

  const merged = useMemo(() => {
    if (!needsLookup || !settledForRef || !fetched.entries.length) return components;
    const seen = new Set(components.map((c) => c.id));
    const added = fetched.entries.filter((c) => !seen.has(c.id));
    return added.length ? [...components, ...added] : components;
  }, [components, fetched, needsLookup, settledForRef]);

  return {
    components: merged,
    loading: needsLookup && !settledForRef,
    failed: needsLookup && settledForRef && fetched.failed,
  };
}

/**
 * Lazily fetches `<tileBase>.component.json` when the selected block declares `hasSettings` / `settingsUrl`
 * without inline `settings`, returning `components` enriched with the loaded schema.
 */
export function useLazyComponentSettings(
  components: readonly ICatalogEntry[],
  selectedRef: string | undefined,
): readonly ICatalogEntry[] {
  const entry = useMemo(
    () => findCatalogEntry(components, selectedRef),
    [components, selectedRef],
  );
  const url = entry && entry.settings === undefined ? entry.settingsUrl : undefined;
  const [loaded, setLoaded] = useState<{ readonly url: string; readonly schema: Record<string, unknown> } | null>(null);

  useEffect(() => {
    if (!url) return undefined;
    let alive = true;
    void fetchComponentSettings(url).then((schema) => {
      if (alive && schema) setLoaded({ url, schema });
    });
    return () => {
      alive = false;
    };
  }, [url]);

  return useMemo(() => {
    if (!url || !loaded || loaded.url !== url || !entry) return components;
    return components.map((c) => (c.id === entry.id ? { ...c, settings: loaded.schema } : c));
  }, [components, entry, loaded, url]);
}
