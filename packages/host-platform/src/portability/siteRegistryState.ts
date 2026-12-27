import type { ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import { safeStoreKey } from '@mosetta/stores';
import { BackupIntegrityError } from './errors';
import { parseArchiveJson, sha256Hex } from './siteArchiveFormat';

type TCell = string | number | null;
export type TSiteRow = Record<string, TCell>;
import { MEMORY_KINDS, RECORDS, sections } from './siteRegistrySections';

export const SITE_REGISTRY_PATH = 'registry/site.json';
export interface ISiteStateRecord { section: string; value: string }
export interface IPortableMediaRow { resourceId: string; incarnation: string; sha256: string; size: number; type: string; finalKey: string }
export interface ISiteMediaSource { key: string; generation: number }
interface IRestoreTarget {
  readonly project: string;
  readonly media: Map<string, IRestoredMedia>;
  readonly source: ISiteMediaSource | null;
  readonly bootstrapManifest?: { bucket: string; key: string; digest: string; etag: string };
}
export interface IRestoredMedia { savedVersion: string; publicUrl?: string }
const invalid = (message: string): never => {
  throw new BackupIntegrityError(message);
};
const fingerprint = (values: unknown[]) => sha256Hex(new TextEncoder().encode(JSON.stringify(values)));

export class SiteRegistryState {
  readonly rows = new Map<string, TSiteRow[]>();

  constructor(readonly records: ISiteStateRecord[]) {
    if (!Array.isArray(records)) invalid('Malformed site registry archive');
    const seen = new Set<string>();
    for (const record of records) {
      const def = sections.find((s) => s.table === record?.section);
      if (!def || typeof record.value !== 'string') throw new BackupIntegrityError('Unknown site registry section');
      const row = parseArchiveJson(record.value, 'Malformed site registry row') as TSiteRow;
      if (!row || Object.keys(row).length !== def.columns.length || !def.columns.every((k) => Object.hasOwn(row, k) && (row[k] === null || typeof row[k] === 'string' || Number.isSafeInteger(row[k])))) {
        invalid('Malformed site registry row');
      }
      const pk = JSON.stringify([def.table, ...def.key.map((k) => row[k])]);
      if (seen.has(pk)) invalid('Duplicate site registry identity');
      seen.add(pk);
      const rows = this.rows.get(def.table) ?? [];
      rows.push(row);
      this.rows.set(def.table, rows);
    }
  }

  static async read(db: ISqlDatabase, project: string): Promise<SiteRegistryState> {
    const result = await db.prepare(RECORDS).bind(project).all<ISiteStateRecord>();
    return new SiteRegistryState(result.results);
  }

  media(): IPortableMediaRow[] {
    return (this.rows.get('media_saved_resources') ?? []).map((r) => {
      if (typeof r.resource_id !== 'string' || typeof r.incarnation !== 'string' || !/^[\w-]+$/.test(r.resource_id)
        || !/^[\w-]+$/.test(r.incarnation) || typeof r.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.sha256)
        || typeof r.size !== 'number' || r.size <= 0 || typeof r.content_type !== 'string' || typeof r.final_key !== 'string') {
        throw new BackupIntegrityError('Invalid saved media in site archive');
      }
      return { resourceId: r.resource_id, incarnation: r.incarnation, sha256: r.sha256, size: r.size, type: r.content_type, finalKey: safeStoreKey(r.final_key) };
    });
  }

  validate(files: ReadonlyMap<string, Uint8Array>, project: string, mediaBytesMatchType: (bytes: Uint8Array, type: string) => boolean): void {
    this.validateBlobs(files);
    this.validateOwnership();
    this.validateProjectOptions();
    this.validateEditorReferences();
    this.validateMedia(files, project, mediaBytesMatchType);
  }

  private validateProjectOptions(): void {
    for (const role of this.rows.get('project_roles') ?? []) {
      if (typeof role.id !== 'string' || role.id === 'owner' || typeof role.allowances !== 'string' || typeof role.includes !== 'string'
        || !Array.isArray(parseArchiveJson(role.allowances, 'Invalid archived project role'))
        || !Array.isArray(parseArchiveJson(role.includes, 'Invalid archived project role'))) invalid('Invalid archived project role');
    }
    const disabled = this.rows.get('projects')?.[0]?.disabled_distributions;
    if (disabled !== undefined) {
      if (typeof disabled !== 'string') return invalid('Invalid archived palette preferences');
      const names = parseArchiveJson(disabled, 'Invalid archived palette preferences');
      if (!Array.isArray(names) || names.some((name) => typeof name !== 'string')) invalid('Invalid archived palette preferences');
    }
  }

  assertManifestHead(bytes?: Uint8Array): void {
    const head = this.rows.get('project_content_heads')?.[0];
    if (!head) return;
    const manifest = bytes ? parseArchiveJson(bytes, 'Invalid published site manifest') : undefined;
    if (!manifest || typeof manifest !== 'object' || !('revision' in manifest) || !('generation' in manifest)
      || manifest.revision !== head.revision || manifest.generation !== head.generation) {
      invalid('Published site manifest disagrees with the captured editor head');
    }
  }

  private validateBlobs(files: ReadonlyMap<string, Uint8Array>): void {
    for (const kind of ['project_content_drafts', 'project_content_versions']) {
      for (const row of this.rows.get(kind) ?? []) {
        const body = files.get(`content/${row.blob_key}`);
        if (typeof row.blob_sha256 !== 'string' || row.blob_key !== `blobs/${row.blob_sha256}.json`
          || !body || sha256Hex(body) !== row.blob_sha256) invalid('Missing or inconsistent editor blob');
      }
    }
  }

  private ownership(): Map<TCell, TSiteRow> {
    return new Map((this.rows.get('resource_ownership') ?? []).map((r) => [r.resource_id, r]));
  }

  private validateOwnership(): void {
    const ownership = this.ownership();
    const scopes = new Set((this.rows.get('project_scopes') ?? []).map((r) => r.id));
    for (const row of ownership.values()) {
      if (!['media', 'pages', 'prefabs', ...MEMORY_KINDS].includes(String(row.kind)) || (row.state === 'live' && !scopes.has(row.scope_id))) invalid('Invalid resource scope');
    }
    for (const row of this.rows.get('project_content_entities') ?? []) {
      const owner = ownership.get(row.resource_id);
      if (!owner || owner.kind !== row.kind || (owner.state === 'live' && owner.lookup_key !== `${row.kind}/${row.name}`)) invalid('Invalid editor ownership');
    }
  }

  private validateEditorReferences(): void {
    const entities = new Map((this.rows.get('project_content_entities') ?? []).map((r) => [r.resource_id, r]));
    const versions = new Set((this.rows.get('project_content_versions') ?? []).map((r) => JSON.stringify([r.resource_id, r.rev])));
    for (const entity of entities.values()) {
      if (typeof entity.name !== 'string' || !/^[a-z][A-Za-z0-9]*$/.test(entity.name)) invalid('Invalid archived entity name');
      if (entity.live_rev !== null && !versions.has(JSON.stringify([entity.resource_id, entity.live_rev]))) invalid('Missing live editor version');
    }
    for (const table of ['project_content_drafts', 'project_content_versions']) {
      for (const row of this.rows.get(table) ?? []) {
        if (!entities.has(row.resource_id)) invalid('Missing parent for editor revision');
        if (table === 'project_content_drafts' && (typeof row.draft_id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(row.draft_id))) {
          invalid('Invalid archived draft ID');
        }
      }
    }
  }

  private validateMedia(files: ReadonlyMap<string, Uint8Array>, project: string, mediaBytesMatchType: (bytes: Uint8Array, type: string) => boolean): void {
    const ownership = this.ownership();
    const media = new Map(this.media().map((r) => [r.resourceId, r]));
    const savedPaths = new Set([...media.values()].map((item) => `content/__mosetta_media__/${SiteRegistryState.savedKey(project, item)}`));
    for (const path of files.keys()) {
      if (path.startsWith('content/__mosetta_media__/') && !savedPaths.has(path)) invalid('Unknown managed media object in archive');
    }
    for (const m of media.values()) {
      const owner = ownership.get(m.resourceId);
      const bytes = files.get(`content/__mosetta_media__/${SiteRegistryState.savedKey(project, m)}`);
      if (!owner || owner.kind !== 'media' || owner.incarnation !== m.incarnation || !bytes
        || bytes.length !== m.size || sha256Hex(bytes) !== m.sha256) throw new BackupIntegrityError('Incomplete archived private media');
      if (!mediaBytesMatchType(bytes, m.type)) invalid('Archived media bytes do not match their declared format');
    }
    this.validatePublicMedia(files, media);
  }

  private validatePublicMedia(files: ReadonlyMap<string, Uint8Array>, media: Map<string, IPortableMediaRow>): void {
    for (const row of this.rows.get('media_resource_publications') ?? []) {
      const m = media.get(String(row.resource_id));
      const bytes = m && files.get(`media/${m.finalKey}`);
      if ((row.state !== 'published' && row.state !== 'sealed') || row.incarnation !== m?.incarnation || !bytes || sha256Hex(bytes) !== m.sha256) invalid('Incomplete public media release');
    }
  }

  static savedKey(project: string, m: IPortableMediaRow): string {
    return `saved/${project}/${m.resourceId}/${m.incarnation}/${m.sha256}`;
  }

  private async matchingPublications(db: ISqlDatabase, project: string, rows: TSiteRow[]): Promise<TSiteRow[]> {
    const sealed = await db.prepare(`SELECT resource_id,incarnation,operation_id FROM media_resource_publications
      WHERE project_id=? AND state='sealed'`).bind(project).all<{ resource_id: string; incarnation: string; operation_id: string }>();
    const pending = new Set(sealed.results.filter((r) => r.operation_id === fingerprint([project, 'media_resource_publications', r.resource_id, r.incarnation])).map((r) => r.resource_id));
    return rows.map((r) => r.state === 'sealed' && pending.has(String(r.resource_id)) ? { ...r, state: 'published' } : r);
  }

  private async isBootstrap(db: ISqlDatabase, project: string, existing: SiteRegistryState): Promise<boolean> {
    const entities = existing.rows.get('project_content_entities') ?? [];
    const versions = existing.rows.get('project_content_versions') ?? [];
    const owners = existing.rows.get('resource_ownership') ?? [];
    const head = existing.rows.get('project_content_heads')?.[0];
    if (!entities.length || head?.revision !== 1 || versions.length !== entities.length || owners.length !== entities.length
      || existing.rows.has('project_content_drafts') || existing.rows.has('project_content_gone')
      || entities.some((row) => row.deleted || row.live_rev !== 1 || row.next_rev !== 2)
      || owners.some((row) => row.state !== 'live' || row.scope_id !== 'common' || row.access_version !== 1)) return false;
    return Boolean(await db.prepare(`SELECT 1 FROM project_creations c JOIN project_creation_steps s ON s.creation_id=c.id
      WHERE c.project_id=? AND c.state='completed' AND s.step_id GLOB '[0-9]*:bootstrap-content' AND s.state='completed'
      AND json_extract(s.result_json,'$.entities')=?`).bind(project, entities.length).first());
  }

  private async assertContents(
    db: ISqlDatabase, project: string, snapshot: { existing: SiteRegistryState; bootstrap: boolean },
  ): Promise<void> {
    const { existing, bootstrap } = snapshot;
    for (const def of sections) {
      if (bootstrap && (def.table.startsWith('project_content_') || def.table === 'resource_ownership')) continue;
      const archived = this.rows.get(def.table) ?? [];
      const incoming = def.table === 'media_resource_publications' ? archived.map((r) => ({ ...r, state: 'published' })) : archived;
      const actual = existing.rows.get(def.table) ?? [];
      const old = def.table === 'media_resource_publications' ? await this.matchingPublications(db, project, actual) : actual;
      if (def.table === 'project_scopes') continue;
      // Disjoint projects have separate route manifests. Do not mix independently edited histories.
      if (old.length && (incoming.length !== old.length || JSON.stringify(incoming.map((r) => JSON.stringify(r)).sort()) !== JSON.stringify(old.map((r) => JSON.stringify(r)).sort()))) {
        invalid('Target project already contains conflicting editable state');
      }
    }
  }

  async assertTarget(db: ISqlDatabase, project: string, allowBootstrap: boolean): Promise<{ existing: SiteRegistryState; bootstrap: boolean; namespace: string }> {
    const target = await db.prepare('SELECT COALESCE(namespace, subdomain) AS namespace FROM projects WHERE id=?')
      .bind(project).first<{ namespace: string }>();
    if (!target) throw new BackupIntegrityError('Register the target project before importing its editor');
    const existing = await SiteRegistryState.read(db, project);
    const bootstrap = allowBootstrap && this.rows.has('project_content_heads') && await this.isBootstrap(db, project, existing);
    await this.assertContents(db, project, { existing, bootstrap });
    const archivedScopes = this.rows.get('project_scopes') ?? [];
    const scopeConflict = await db.prepare(`SELECT 1 AS conflict FROM json_each(?) j
      JOIN project_scopes s ON s.project_id=? AND (s.id=json_extract(j.value,'$.id') OR s.title_key=json_extract(j.value,'$.title_key'))
      WHERE s.id<>json_extract(j.value,'$.id') OR s.title_key<>json_extract(j.value,'$.title_key') LIMIT 1`)
      .bind(JSON.stringify(archivedScopes), project).first();
    if (scopeConflict) invalid('Conflicting scope in target project');
    return { existing, bootstrap, namespace: target.namespace };
  }

  async restore(db: ISqlDatabase, target: IRestoreTarget): Promise<void> {
    const { project } = target;
    const { existing, bootstrap } = await this.assertTarget(db, project, Boolean(target.bootstrapManifest));
    const records = JSON.stringify(existing.records);
    const plan: ISqlStatement[] = [db.prepare(`WITH current AS (${RECORDS}), expected AS
        (SELECT json_extract(value,'$.section') AS section,json_extract(value,'$.value') AS value FROM json_each(?2))
      INSERT INTO project_io_assert(required) SELECT NULL WHERE EXISTS(SELECT * FROM current EXCEPT SELECT * FROM expected)
      OR EXISTS(SELECT * FROM expected EXCEPT SELECT * FROM current)`).bind(project, records)];
    plan.push(db.prepare(`INSERT INTO project_io_assert(required) SELECT NULL WHERE EXISTS (
      SELECT 1 FROM json_each(?) j JOIN project_scopes s ON s.project_id=? AND
      (s.id=json_extract(j.value,'$.id') OR s.title_key=json_extract(j.value,'$.title_key'))
      WHERE s.id<>json_extract(j.value,'$.id') OR s.title_key<>json_extract(j.value,'$.title_key'))`)
      .bind(JSON.stringify(this.rows.get('project_scopes') ?? []), project));
    if (bootstrap) {
      const manifest = target.bootstrapManifest!;
      plan.push(
        db.prepare('INSERT INTO site_archive_object_digests(bucket,object_key,sha256) VALUES(?,?,?)')
          .bind(manifest.bucket, manifest.key, manifest.digest),
      );
      for (const table of ['project_content_versions', 'project_content_entities', 'project_content_heads', 'resource_ownership']) {
        plan.push(db.prepare(`DELETE FROM ${table} WHERE project_id=?`).bind(project));
      }
    }
    for (const def of sections) {
      const rows = (this.rows.get(def.table) ?? []).map((r) => this.targetRow(def.table, r, target));
      if (!rows.length) continue;
      if (def.table === 'projects') {
        plan.push(db.prepare('UPDATE projects SET disabled_distributions=? WHERE id=?').bind(rows[0].disabled_distributions, project));
        continue;
      }
      const cols = Object.keys(rows[0]);
      // Columns originate only from the fixed section schema and target-side media facts.
      const values = cols.map((column) => def.table === 'media_saved_resources' && column === 'source_generation'
        ? '(SELECT source_generation FROM project_resource_catalogues WHERE project_id=?1)'
        : `json_extract(value,'$.${column}')`);
      plan.push(db.prepare(`INSERT INTO ${def.table}(project_id,${cols.join(',')}) SELECT ?1,${values.join(',')}
        FROM json_each(?2) WHERE 1 ON CONFLICT(project_id${def.key.map((k) => `,${k}`).join('')}) DO NOTHING`).bind(project, JSON.stringify(rows)));
    }
    if (bootstrap) {
      plan.push(db.prepare('UPDATE project_content_heads SET manifest_etag=? WHERE project_id=?')
        .bind(target.bootstrapManifest!.etag, project));
    }
    await db.batch(plan);
  }

  private targetRow(table: string, row: TSiteRow, target: IRestoreTarget): TSiteRow {
    const { project, media, source } = target;
    if (table !== 'media_saved_resources' && table !== 'media_resource_publications') return row;
    const id = String(row.resource_id);
    const stored = media.get(id);
    if (!stored || !source) throw new BackupIntegrityError('Target media binding is incomplete');
    const operation = fingerprint([project, table, id, row.incarnation]);
    if (table === 'media_resource_publications') {
      if (!stored.publicUrl) throw new BackupIntegrityError('Target public media is incomplete');
      return { ...row, state: 'sealed', operation_id: operation, copy_digest: operation, public_url: stored.publicUrl, public_version: null, request_digest: null };
    }
    return { ...row, completion_operation_id: operation, source_key: source.key, source_generation: source.generation,
      saved_key: `saved/${project}/${id}/${row.incarnation}/${row.sha256}`, saved_version: stored.savedVersion };
  }
}
