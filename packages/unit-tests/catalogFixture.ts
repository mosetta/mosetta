// Shared three-tier catalog fixture helpers for unit tests (`index.json` + `<pkg>@<ver>/manifest.json` + lazy `.component.json`).
import { buildSideCatalog } from '../core/src/catalog.mjs';
import type { IStoreIndex } from '../core/src/catalog.mjs';
import { tileArtifactPath } from '../core/src/naming.mjs';

export const EMPTY_STORE_INDEX: IStoreIndex = { version: 1, palettes: {} };

/** Builds a key -> JSON value map for a three-tier store from a flat descriptor array. */
export function threeTierStoreFiles(
  entities: readonly { readonly id: string; readonly [key: string]: unknown }[],
  options: { readonly includeSettingsFiles?: boolean } = {},
): Map<string, unknown> {
  const { index, manifests, depsIndex } = buildSideCatalog(entities);
  const files = new Map<string, unknown>();
  files.set('index.json', index);
  if (depsIndex && Object.keys(depsIndex.entries).length > 0) files.set('deps/index.json', depsIndex);
  for (const [key, manifest] of manifests) files.set(key, manifest);
  if (options.includeSettingsFiles !== false) {
    for (const entity of entities) {
      const id = typeof entity.id === 'string' ? entity.id : '';
      if (!id) continue;
      if (entity.settings !== undefined || entity.telemetryEvents !== undefined || entity.paletteTelemetryEvents !== undefined) {
        const jsonKey = tileArtifactPath(id, 'json');
        if (jsonKey) files.set(jsonKey, entity);
      }
    }
  }
  return files;
}

/** Serves a three-tier store for a single host from a flat descriptor array. */
export function threeTierResponseFor(
  urlOrPath: string,
  entities: readonly { readonly id: string; readonly [key: string]: unknown }[],
): Response {
  const rel = urlOrPath.replace(/^https?:\/\/[^/]+\//, '').replace(/^\/+/, '');
  const files = threeTierStoreFiles(entities);
  const value = files.get(rel);
  return value !== undefined ? Response.json(value) : new Response(null, { status: 404 });
}
