import { compareVersions } from '@mosetta/content/versions';
import { TILE_FACETS, formatBlueprintRef, formatPrefabRef, formatTileId, parseTileId } from '@mosetta/core/naming';
import type { TTileFacet } from '@mosetta/core/naming';
import { StoreCapabilityCore } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import { PALETTE_ID_RE, paletteIdOf } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { readStoreCatalog } from '../../palettes/storeCatalogReader';
import { upgradePinnedTileRef } from './operatorInternalMigration';

const SYSTEM_PALETTES = ['@mosetta/platform', '@mosetta/docs', '@mosetta/landing', '@mosetta/assistant'] as const;
const SYSTEM_PALETTE_OWNERS: Readonly<Record<string, string>> = {
  '@mosetta/platform': 'platform',
  '@mosetta/docs': 'docs',
  '@mosetta/landing': 'landing',
  '@mosetta/assistant': 'assistant',
};
const LEGACY_NS_MARKER = ['', 'ns', ''].join('_');
const LEGACY_TOKEN_RE = new RegExp(`${LEGACY_NS_MARKER}([a-z0-9._-]+)_t_([a-z0-9._-]+)_n_([A-Za-z0-9._/-]+)_v_([A-Za-z0-9_]+)`, 'g');

const LEGACY_BRAND_TO_PKG: Readonly<Record<string, string>> = {
  'mosetta-editor': '@mosetta/editor',
  'mosetta-ui': '@mosetta/ui-kit-react',
  'mosetta-blog': '@mosetta/blog-kit',
  'mosetta-i18n': '@mosetta/i18n-kit',
  'mosetta-framework': '@mosetta/framework',
  'mosetta-api': '@mosetta/api',
  cabinet: '@mosetta/platform',
  docs: '@mosetta/docs',
  landing: '@mosetta/landing',
  assistant: '@mosetta/assistant',
  lab: '@mosetta/lab',
  platform: '@mosetta/platform',
  playground: '@mosetta/playground',
};

function decodeLegacyVersion(encoded: string): string {
  return encoded.replace(/^(\d+)_(\d+)_(\d+)(?:_(.+))?$/, (...groups: string[]) => {
    const [, major, minor, patch, pre] = groups;
    return pre ? `${major}.${minor}.${patch}-${pre.replaceAll('_', '.')}` : `${major}.${minor}.${patch}`;
  });
}

function canonicalPkgOf(legacyBrand: string): string {
  const mapped = LEGACY_BRAND_TO_PKG[legacyBrand];
  if (mapped) return mapped;
  if (legacyBrand.startsWith('a_')) {
    const rest = legacyBrand.slice(2);
    const sep = rest.indexOf('_');
    if (sep > 0) return `@${rest.slice(0, sep)}/${rest.slice(sep + 1)}`;
  }
  return legacyBrand;
}

function addCatalogVersion(versions: Map<string, string>, key: string, version: string): void {
  const prev = versions.get(key);
  if (!prev || compareVersions(version, prev) > 0) versions.set(key, version);
}

function connectorDedupeKey(provider: IStoreConnector): string {
  const connector = provider.connector;
  if (connector.transport === 'web') return `web:${connector.url}`;
  if (connector.transport === 's3') return `s3:${connector.endpoint}|${connector.bucket}|${connector.prefix ?? ''}`;
  return `cap:${provider.name}`;
}

async function readCatalogModules(provider: IStoreConnector, contentFetch: typeof fetch, versions: Map<string, string>): Promise<void> {
  const handle = new StoreCapabilityCore({ provider, mode: 'read' }, contentFetch);
  const entries = await readStoreCatalog(handle, {
    allowedPalettes: provider.palettes ? new Set(provider.palettes) : null,
    neededVersions: new Map(),
    allowMissing: true,
  }).catch(() => null);
  if (!entries) return;
  for (const entry of entries) {
    const parsed = typeof entry?.id === 'string' ? parseTileId(entry.id) : null;
    if (!parsed || parsed.version === 'live') continue;
    addCatalogVersion(versions, `${parsed.pkg}/${parsed.tile}/${parsed.facet}`, parsed.version);
    if (parsed.facet === 'component') addCatalogVersion(versions, `${parsed.pkg}/${parsed.tile}`, parsed.version);
  }
}

/** Loads latest released module versions from `projects/platform/index.json` and project code stores. */
export async function loadLatestCatalogVersions(
  providers: (project: IProjectRecord) => readonly IStoreConnector[],
  contentFetch: typeof fetch,
  sampleProject: IProjectRecord,
): Promise<Map<string, string>> {
  const versions = new Map<string, string>();
  const connectors = providers({
    ...sampleProject,
    palettes: [...SYSTEM_PALETTES],
    paletteOwners: { ...SYSTEM_PALETTE_OWNERS, ...sampleProject.paletteOwners },
  }).filter((one) => one.store === 'public-code');
  const seen = new Set<string>();
  for (const provider of connectors) {
    const dedupeKey = connectorDedupeKey(provider);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    await readCatalogModules(provider, contentFetch, versions);
  }
  return versions;
}

function rewriteLegacyString(
  text: string,
  projectNamespace: string,
  latestVersions: ReadonlyMap<string, string>,
): { readonly value: string; readonly changed: boolean } {
  if (!text.includes(LEGACY_NS_MARKER)) return upgradePinnedTileRef(text, latestVersions);
  let changed = false;
  const value = text.replace(LEGACY_TOKEN_RE, (...groups: string[]) => {
    const [full, legacyBrand, facet, tile, ver] = groups;
    if (facet === 'package') return full;
    if (facet === 'prefab') {
      const prefabPkg = legacyBrand === 'mosetta-editor'
        ? '@mosetta/editor'
        : (legacyBrand === projectNamespace || legacyBrand === 'template' ? projectNamespace : canonicalPkgOf(legacyBrand));
      changed = true;
      return formatPrefabRef(prefabPkg, tile);
    }
    if (!TILE_FACETS.has(facet as TTileFacet)) return full;
    const pkg = canonicalPkgOf(legacyBrand);
    const version = latestVersions.get(`${pkg}/${tile}/${facet}`)
      ?? (facet === 'component' ? latestVersions.get(`${pkg}/${tile}`) : undefined)
      ?? decodeLegacyVersion(ver);
    changed = true;
    return facet === 'component'
      ? formatBlueprintRef({ pkg, version, tile })
      : formatTileId({ pkg, version, tile, facet: facet as TTileFacet });
  });
  return { value, changed };
}

/** Recursively rewrites legacy module and prefab references inside a content JSON document. */
export function rewriteLegacyDoc(
  node: unknown,
  projectNamespace: string,
  latestVersions: ReadonlyMap<string, string>,
): { readonly value: unknown; readonly changed: boolean } {
  if (typeof node === 'string') return rewriteLegacyString(node, projectNamespace, latestVersions);
  if (Array.isArray(node)) {
    let changed = false;
    const next = node.map((item) => {
      const res = rewriteLegacyDoc(item, projectNamespace, latestVersions);
      if (res.changed) changed = true;
      return res.value;
    });
    return { value: changed ? next : node, changed };
  }
  if (node && typeof node === 'object') {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      const res = rewriteLegacyDoc(v, projectNamespace, latestVersions);
      if (res.changed) changed = true;
      out[k] = res.value;
    }
    return { value: changed ? out : node, changed };
  }
  return { value: node, changed: false };
}

const SYSTEM_PALETTE_BRAND_MAP: Readonly<Record<string, string>> = {
  cabinet: '@mosetta/platform',
  docs: '@mosetta/docs',
  'docs-site': '@mosetta/docs',
  landing: '@mosetta/landing',
  assistant: '@mosetta/assistant',
};

export interface IMigratedPaletteRecord {
  readonly fromBrand: string;
  readonly toBrand: string;
  readonly projectId: string;
  readonly paletteId: string;
  readonly action: 'migrated' | 'merged' | 'backfilled_id';
}

export interface IMigratedAttachmentRecord {
  readonly projectId: string;
  readonly fromBrand: string;
  readonly toBrand: string;
  readonly action: 'migrated' | 'deduped';
}

export interface IMigratePalettesResult {
  readonly migratedPalettes: readonly IMigratedPaletteRecord[];
  readonly migratedAttachments: readonly IMigratedAttachmentRecord[];
}

interface IPaletteDbRow {
  id: string | null;
  readonly brand: string;
  readonly project_id: string;
  readonly created_at: string;
}

const isValidPaletteHexId = (id: string | null): id is string => typeof id === 'string' && /^pal_[0-9a-f]{8,}$/i.test(id) && PALETTE_ID_RE.test(id);

function appendAttachmentMigrations(input: {
  readonly database: ISqlDatabase;
  readonly fromBrand: string;
  readonly toBrand: string;
  readonly fromProjects: ReadonlySet<string>;
  readonly toProjects: Set<string>;
  readonly statements: ISqlStatement[];
  readonly migratedAttachments: IMigratedAttachmentRecord[];
}): void {
  for (const projectId of input.fromProjects) {
    if (input.toProjects.has(projectId)) {
      input.statements.push(input.database.prepare('DELETE FROM palette_attachments WHERE project_id = ? AND brand = ?').bind(projectId, input.fromBrand));
      input.migratedAttachments.push({ projectId, fromBrand: input.fromBrand, toBrand: input.toBrand, action: 'deduped' });
    } else {
      input.statements.push(input.database.prepare('UPDATE palette_attachments SET brand = ? WHERE project_id = ? AND brand = ?').bind(input.toBrand, projectId, input.fromBrand));
      input.toProjects.add(projectId);
      input.migratedAttachments.push({ projectId, fromBrand: input.fromBrand, toBrand: input.toBrand, action: 'migrated' });
    }
  }
}

async function migrateSingleLegacyPalette(input: {
  readonly database: ISqlDatabase;
  readonly row: IPaletteDbRow;
  readonly canonical: Map<string, IPaletteDbRow>;
  readonly attachedByBrand: Map<string, Set<string>>;
  readonly migratedPalettes: IMigratedPaletteRecord[];
  readonly migratedAttachments: IMigratedAttachmentRecord[];
}): Promise<string> {
  const { database, row, canonical, attachedByBrand, migratedPalettes, migratedAttachments } = input;
  const toBrand = SYSTEM_PALETTE_BRAND_MAP[row.brand];
  const statements: ISqlStatement[] = [];
  const existing = canonical.get(toBrand);
  if (!existing) {
    const targetId = isValidPaletteHexId(row.id) ? row.id : paletteIdOf();
    if (row.id !== null) statements.push(database.prepare('UPDATE tile_palettes SET id = NULL WHERE brand = ?').bind(row.brand));
    statements.push(database.prepare('INSERT INTO tile_palettes (id, brand, project_id, created_at) VALUES (?, ?, ?, ?)').bind(targetId, toBrand, row.project_id, row.created_at));
    canonical.set(toBrand, { id: targetId, brand: toBrand, project_id: row.project_id, created_at: row.created_at });
    migratedPalettes.push({ fromBrand: row.brand, toBrand, projectId: row.project_id, paletteId: targetId, action: 'migrated' });
  } else {
    if (!isValidPaletteHexId(existing.id)) {
      const fixedId = paletteIdOf();
      statements.push(database.prepare('UPDATE tile_palettes SET id = ? WHERE brand = ?').bind(fixedId, toBrand));
      existing.id = fixedId;
    }
    migratedPalettes.push({ fromBrand: row.brand, toBrand, projectId: existing.project_id, paletteId: existing.id, action: 'merged' });
  }
  const fromProjects = attachedByBrand.get(row.brand) ?? new Set<string>();
  let toProjects = attachedByBrand.get(toBrand);
  if (!toProjects) {
    toProjects = new Set<string>();
    attachedByBrand.set(toBrand, toProjects);
  }
  appendAttachmentMigrations({ database, fromBrand: row.brand, toBrand, fromProjects, toProjects, statements, migratedAttachments });
  statements.push(database.prepare('DELETE FROM tile_palettes WHERE brand = ?').bind(row.brand));
  await database.batch(statements);
  return toBrand;
}

/** Migrates legacy unscoped system `tile_palettes` and `palette_attachments` to canonical `@mosetta/*` brands. */
export async function migrateOperatorPalettes(input: {
  readonly database: ISqlDatabase;
}): Promise<IMigratePalettesResult> {
  const allBrands = [...Object.keys(SYSTEM_PALETTE_BRAND_MAP), ...new Set(Object.values(SYSTEM_PALETTE_BRAND_MAP))];
  const placeholders = allBrands.map(() => '?').join(', ');
  const paletteRows = await input.database.prepare(
    `SELECT id, brand, project_id, created_at FROM tile_palettes WHERE brand IN (${placeholders}) ORDER BY brand`,
  ).bind(...allBrands).all<IPaletteDbRow>();
  const canonical = new Map<string, IPaletteDbRow>();
  const legacyRows: IPaletteDbRow[] = [];
  for (const row of paletteRows.results) {
    if (row.brand in SYSTEM_PALETTE_BRAND_MAP) legacyRows.push(row);
    else canonical.set(row.brand, { ...row });
  }
  const attachmentRows = await input.database.prepare(
    `SELECT project_id, brand FROM palette_attachments WHERE brand IN (${placeholders}) ORDER BY project_id, brand`,
  ).bind(...allBrands).all<{ project_id: string; brand: string }>();
  const attachedByBrand = new Map<string, Set<string>>();
  for (const row of attachmentRows.results) {
    const set = attachedByBrand.get(row.brand) ?? new Set<string>();
    set.add(row.project_id);
    attachedByBrand.set(row.brand, set);
  }
  const migratedPalettes: IMigratedPaletteRecord[] = [];
  const migratedAttachments: IMigratedAttachmentRecord[] = [];
  const touched = new Set<string>();
  for (const row of legacyRows) {
    touched.add(await migrateSingleLegacyPalette({ database: input.database, row, canonical, attachedByBrand, migratedPalettes, migratedAttachments }));
  }
  for (const [brand, row] of canonical) {
    if (touched.has(brand) || isValidPaletteHexId(row.id)) continue;
    const fixedId = paletteIdOf();
    await input.database.prepare('UPDATE tile_palettes SET id = ? WHERE brand = ?').bind(fixedId, brand).run();
    migratedPalettes.push({ fromBrand: brand, toBrand: brand, projectId: row.project_id, paletteId: fixedId, action: 'backfilled_id' });
  }
  return { migratedPalettes, migratedAttachments };
}
