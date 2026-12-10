import { compareVersions } from '@mosetta/content/versions';
import { formatBlueprintRef, formatTileId, parseBlueprintRef, parseTileId } from '@mosetta/core/naming';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { ISqlDatabase } from '@mosetta/tenancy';

/** Upgrades an outdated pinned tile/blueprint ref (e.g. `@mosetta/ui-kit-react@0.0.9/dock`) to the latest catalog version. */
export function upgradePinnedTileRef(
  text: string,
  latestVersions: ReadonlyMap<string, string>,
): { readonly value: string; readonly changed: boolean } {
  const explicitTile = parseTileId(text);
  const parsed = explicitTile ?? parseBlueprintRef(text);
  if (!parsed || parsed.version === 'live') return { value: text, changed: false };
  const latest = latestVersions.get(`${parsed.pkg}/${parsed.tile}/${parsed.facet}`)
    ?? (parsed.facet === 'component' ? latestVersions.get(`${parsed.pkg}/${parsed.tile}`) : undefined);
  if (!latest || compareVersions(latest, parsed.version) <= 0) return { value: text, changed: false };
  const value = explicitTile
    ? formatTileId({ pkg: parsed.pkg, version: latest, tile: parsed.tile, facet: parsed.facet })
    : formatBlueprintRef({ pkg: parsed.pkg, version: latest, tile: parsed.tile });
  return { value, changed: value !== text };
}

export interface IMigratedInternalProject {
  readonly id: string;
  readonly subdomain: string;
  readonly applied: readonly string[];
}

export interface IMigrateInternalResult {
  readonly updated: readonly IMigratedInternalProject[];
  readonly skipped: readonly string[];
}

/** Applies explicit host INTERNAL database migrations idempotently across active projects. */
export async function migrateOperatorInternalDatabases(input: {
  readonly database: ISqlDatabase;
  readonly openInternal: (projectId: string) => IDatabaseRpc | null;
  readonly migrations: Parameters<IDatabaseRpc['migrate']>[0];
  readonly projectId?: string;
  readonly projectSubdomain?: string;
}): Promise<IMigrateInternalResult> {
  const sql = input.projectId
    ? 'SELECT id, subdomain FROM projects WHERE status = \'active\' AND id = ? ORDER BY created_at ASC'
    : input.projectSubdomain
      ? 'SELECT id, subdomain FROM projects WHERE status = \'active\' AND subdomain = ? ORDER BY created_at ASC'
      : 'SELECT id, subdomain FROM projects WHERE status = \'active\' ORDER BY created_at ASC';
  const filter = input.projectId ?? input.projectSubdomain;
  const rows = (filter
    ? await input.database.prepare(sql).bind(filter).all<{ id: string; subdomain: string }>()
    : await input.database.prepare(sql).all<{ id: string; subdomain: string }>()).results;
  const updated: IMigratedInternalProject[] = [];
  const skipped: string[] = [];
  for (const row of rows) {
    const internal = input.openInternal(row.id);
    if (!internal) {
      skipped.push(row.subdomain);
      continue;
    }
    const applied = await internal.migrate(input.migrations);
    if (applied.length > 0) updated.push({ id: row.id, subdomain: row.subdomain, applied });
    else skipped.push(row.subdomain);
  }
  return { updated, skipped };
}
