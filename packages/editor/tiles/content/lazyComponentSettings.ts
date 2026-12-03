// Lazy per-tile `<tileBase>.component.json` settings schema loader with session-wide caching.
import { useEffect, useMemo, useState } from 'react';
import type { ICatalogEntry } from '@mosetta/content';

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

/**
 * Lazily fetches `<tileBase>.component.json` when the selected block declares `hasSettings` / `settingsUrl`
 * without inline `settings`, returning `components` enriched with the loaded schema.
 */
export function useLazyComponentSettings(
  components: readonly ICatalogEntry[],
  selectedRef: string | undefined,
): readonly ICatalogEntry[] {
  const entry = useMemo(
    () => (selectedRef ? components.find((c) => c.id === selectedRef) : undefined),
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
