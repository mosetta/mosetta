import { encodeKey, safeStoreKey } from '@mosetta/stores';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { BackupConfigError, BackupIntegrityError } from './errors';
import type { ISitePortabilityConfig } from './siteArchive';
import { sha256Hex } from './siteArchiveFormat';
import { archiveObjectWaves, SiteArchiveWrites } from './siteArchiveWrites';
import { SiteRegistryState } from './siteRegistryState';
import type { IPortableMediaRow, IRestoredMedia, ISiteMediaSource } from './siteRegistryState';

export interface ISiteArchiveObjectWrite {
  readonly bucket: string;
  readonly key: string;
  readonly bytes: Uint8Array;
  readonly contentType?: string;
  readonly cacheControl?: string;
}

export interface ISiteArchiveBucket {
  readonly endpoint: string;
  listAll(bucket: string, prefix: string): Promise<readonly { readonly key: string }[]>;
  getBytes(bucket: string, key: string): Promise<{ bytes: Uint8Array; contentType?: string; etag: string } | null>;
  putSiteFile(file: ISiteArchiveObjectWrite): Promise<string>;
  replaceSiteFile?(file: ISiteArchiveObjectWrite, expectedEtag: string): Promise<string>;
}

interface IBinding {
  endpoint: string; private_bucket: string; private_prefix: string; public_bucket: string; public_prefix: string; public_base: string;
  source_key: string; source_generation: number;
}
interface IStoragePlane { bucket: string; prefix: string }
interface ILayout { content: IStoragePlane; media: IStoragePlane; binding: IBinding | null }
interface IPublicFile { bucket: string; key: string; bytes: Uint8Array; contentType: string; url: string; media: IPortableMediaRow }
type TObjectDestination = { bucket: string; key: string; media?: IPortableMediaRow; public?: boolean; sealed?: boolean };

const EXTERNAL_RELEASE_PRIVATE_RE = /^external-catalog-releases\/[^/]+\/private(?:\/|$)/;

function directory(prefix: string): string {
  if (!prefix.endsWith('/')) throw new BackupIntegrityError('Project storage requires a directory prefix');
  return safeStoreKey(prefix, { allowTrailingSlash: true });
}

function assertMediaEndpoint(registered: IBinding, endpoint: string): void {
  const actual = new URL(endpoint), configured = new URL(registered.endpoint);
  if ((actual.origin !== configured.origin && !(actual.protocol === 'http:' && configured.protocol === 'https:' && actual.host === configured.host)) || actual.pathname.replace(/\/+$/, '') !== configured.pathname.replace(/\/+$/, '')) {
    throw new BackupIntegrityError('Site archive needs access to the project media storage endpoint');
  }
  if (registered.private_bucket === registered.public_bucket) throw new BackupIntegrityError('Project media buckets must be separate');
  directory(registered.private_prefix);
  directory(registered.public_prefix);
}

type TProjectLayout = IBinding & { storage_bucket: string | null; storage_prefix: string };
function storageLayout(cfg: ISitePortabilityConfig, targetProject: string, project: TProjectLayout | null): ILayout {
  const binding = project?.endpoint ? project : null;
  const fallback = `projects/${targetProject}/`;
  return {
    content: { bucket: project?.storage_bucket ?? cfg.projectsBucket, prefix: directory(project?.storage_prefix ?? fallback) },
    media: { bucket: binding?.public_bucket ?? cfg.cdnBucket, prefix: binding?.public_prefix ?? fallback },
    binding,
  };
}

export class SiteArchiveObjects {
  private readonly paths = new Map<string, TObjectDestination>();

  private readonly publicFiles: IPublicFile[] = [];

  readonly restoredMedia = new Map<string, IRestoredMedia>();

  private readonly writes: SiteArchiveWrites;

  private readonly project: string;

  private readonly layout: ILayout;

  private constructor(private cfg: ISitePortabilityConfig, db: ISqlDatabase, target: { project: string; layout: ILayout }) {
    this.writes = new SiteArchiveWrites(db, cfg.s3);
    this.project = target.project;
    this.layout = target.layout;
  }

  static openLegacy(cfg: ISitePortabilityConfig, db: ISqlDatabase, project: string): SiteArchiveObjects {
    return new SiteArchiveObjects(cfg, db, { project, layout: storageLayout(cfg, project, null) });
  }

  static async open(cfg: ISitePortabilityConfig, db: ISqlDatabase, options: { state: SiteRegistryState | null; sourceProject: string; targetProject: string }): Promise<SiteArchiveObjects> {
    const { state, sourceProject, targetProject } = options;
    const project = await db.prepare(`SELECT p.storage_bucket,p.storage_prefix,b.endpoint,b.private_bucket,b.private_prefix,
      b.public_bucket,b.public_prefix,b.public_base,c.source_key,c.source_generation
      FROM projects p LEFT JOIN project_media_storage_bindings b ON b.project_id=p.id
      LEFT JOIN project_resource_catalogues c ON c.project_id=p.id WHERE p.id=?`).bind(targetProject)
      .first<TProjectLayout>();
    const binding = project?.endpoint ? project : null;
    const media = state?.media() ?? [];
    if (media.length && !binding?.source_key) throw new BackupIntegrityError('Project requires a bound media store for this archive');
    if (binding) assertMediaEndpoint(binding, cfg.s3.endpoint);
    const layout = storageLayout(cfg, targetProject, project);
    const result = new SiteArchiveObjects(cfg, db, { project: targetProject, layout });
    if (binding && state) result.mapMedia(state, media, sourceProject);
    return result;
  }

  async exportFiles(push: (path: string, bytes: Uint8Array, type?: string) => void, blobs: ReadonlySet<string> | null): Promise<void> {
    const kinds = ['content', 'media'] as const;
    const listed = await Promise.all(kinds.map((kind) => {
      const { bucket, prefix } = this.layout[kind];
      return this.cfg.s3.listAll(bucket, prefix);
    }));
    const objects = kinds.flatMap((kind, index) => {
      const { bucket, prefix } = this.layout[kind];
      return listed[index].flatMap(({ key }) => {
        if (!key.startsWith(prefix)) throw new BackupIntegrityError('Project storage returned an object outside its prefix');
        const relative = key.slice(prefix.length);
        const path = `${kind}/${relative}`;
        if (!relative || relative.startsWith('__mosetta_media__/') || this.paths.has(path)) return [];
        if (kind === 'content' && (EXTERNAL_RELEASE_PRIVATE_RE.test(relative)
          || relative === 'manifest.json' && this.hasManagedManifest
          || blobs && relative.startsWith('blobs/') && !blobs.has(relative))) return [];
        return [{ bucket, key, path }];
      });
    });
    const files = await archiveObjectWaves(objects, async ({ bucket, key, path }) => {
      const body = await this.cfg.s3.getBytes(bucket, key);
      if (!body) throw new BackupIntegrityError('Project objects changed during export');
      return { path, ...body };
    });
    for (const { path, bytes, contentType } of files) push(path, bytes, contentType);
    if (this.hasManagedManifest) {
      // SQL may supply a manifest that is absent from the raw bucket listing, or hide a legacy shadow.
      const { bucket, prefix } = this.layout.content;
      const manifest = await this.cfg.s3.getBytes(bucket, prefix + 'manifest.json');
      if (manifest) push('content/manifest.json', manifest.bytes, manifest.contentType);
    }
    await this.exportManaged(push);
  }

  get hasManagedManifest(): boolean {
    const { bucket, prefix } = this.layout.content;
    return this.cfg.sqlContentManifests === true && bucket === this.cfg.projectsBucket && prefix === `projects/${this.project}/`;
  }

  get manifestLocation(): { bucket: string; key: string } {
    return { bucket: this.layout.content.bucket, key: this.layout.content.prefix + 'manifest.json' };
  }

  async manifestImportMarker(db: ISqlDatabase): Promise<string | null> {
    const { bucket, key } = this.manifestLocation;
    const row = await db.prepare('SELECT sha256 FROM site_archive_object_digests WHERE bucket=? AND object_key=?')
      .bind(bucket, key).first<{ sha256: string }>();
    return row?.sha256 ?? null;
  }

  async replaceManifest(bytes: Uint8Array, expectedEtag: string): Promise<string> {
    const { bucket, key } = this.manifestLocation;
    const current = await this.cfg.s3.getBytes(bucket, key);
    if (current && current.bytes.length === bytes.length && bytes.every((value, i) => value === current.bytes[i])) return current.etag;
    if (!current || current.etag.replace(/^"|"$/g, '') !== expectedEtag.replace(/^"|"$/g, '') || !this.cfg.s3.replaceSiteFile) {
      throw new BackupIntegrityError('The target manifest changed during import');
    }
    return this.cfg.s3.replaceSiteFile({ bucket, key, bytes, contentType: 'application/json', cacheControl: 'no-cache' }, expectedEtag);
  }

  assertImportedManifest(state: SiteRegistryState | null, manifest: Uint8Array | undefined): void {
    if (this.hasManagedManifest && manifest) state?.assertManifestHead(manifest);
  }

  private mapMedia(state: SiteRegistryState, media: IPortableMediaRow[], sourceProject: string): void {
    const binding = this.layout.binding!;
    const releases = new Map((state.rows.get('media_resource_publications') ?? []).map((r) => [r.resource_id, r.state]));
    for (const item of media) {
      this.paths.set(`content/__mosetta_media__/${SiteRegistryState.savedKey(sourceProject, item)}`, {
        bucket: binding.private_bucket, key: binding.private_prefix + '__mosetta_media__/' + SiteRegistryState.savedKey(this.project, item), media: item,
      });
      if (releases.has(item.resourceId)) this.paths.set(`media/${item.finalKey}`, {
        bucket: binding.public_bucket, key: binding.public_prefix + item.finalKey, media: item, public: true, sealed: releases.get(item.resourceId) === 'sealed',
      });
    }
  }

  private async exportManaged(push: (path: string, bytes: Uint8Array, type?: string) => void): Promise<void> {
    const saved = new Map<string, Uint8Array>();
    // Private objects come first so a sealed public release can fall back to its saved bytes.
    for (const published of [false, true]) {
      const objects = [...this.paths].filter(([, object]) => Boolean(object.public) === published);
      const files = await archiveObjectWaves(objects, async ([name, object]) => {
        const media = object.media!;
        const downloaded = await this.cfg.s3.getBytes(object.bucket, object.key);
        const bytes = downloaded?.bytes ?? (object.sealed ? saved.get(media.resourceId) : undefined);
        if (!bytes) throw new BackupIntegrityError('Saved or published media is missing from its bound store');
        return { name, media, bytes };
      });
      for (const { name, media, bytes } of files) {
        if (!published) saved.set(media.resourceId, bytes);
        push(name, bytes, media.type);
      }
    }
  }

  assertImportFiles(files: readonly { path: string; bytes: Uint8Array; contentType?: string }[]): void {
    for (const { path, bytes, contentType } of files) {
      if (!path.startsWith('media/')) continue;
      const mapped = this.paths.get(path);
      if (mapped?.media && mapped.public) continue;
      if (this.layout.binding !== null) throw new BackupIntegrityError('Public media objects require published media metadata');
      if (typeof contentType !== 'string' || !this.cfg.mediaBytesMatchType(bytes, contentType)) {
        throw new BackupIntegrityError('Archived media bytes do not match their declared format');
      }
    }
  }

  private targetOf(path: string, mapped: TObjectDestination | undefined): { bucket: string; key: string } {
    if (mapped) return mapped;
    const content = path.startsWith('content/');
    const plane = this.layout[content ? 'content' : 'media'];
    return { bucket: plane.bucket, key: plane.prefix + path.slice(content ? 8 : 6) };
  }

  async putFiles(files: readonly { path: string; bytes: Uint8Array; contentType?: string }[], hasEditorState = false): Promise<void> {
    const privateWrites: ISiteArchiveObjectWrite[] = [];
    const mediaIndexes = new Map<number, string>();
    let managedManifest: ISiteArchiveObjectWrite | null = null;
    for (const { path, bytes, contentType } of files) {
      const mapped = this.paths.get(path);
      const file = { ...this.targetOf(path, mapped), bytes, contentType };
      const media = mapped?.media;
      if (media && mapped.public) {
        const url = this.layout.binding!.public_base.replace(/\/*$/, '/') + encodeKey(media.finalKey);
        this.publicFiles.push({ ...file, contentType: media.type, url, media });
        this.mediaRecord(media.resourceId).publicUrl = url;
      } else if (media) {
        mediaIndexes.set(privateWrites.length, media.resourceId);
        privateWrites.push({ ...file, contentType: media.type, cacheControl: 'private, no-store' });
      } else if (path === 'content/manifest.json' && this.hasManagedManifest) {
        const manifestFile = { ...file, cacheControl: 'no-cache' };
        if (hasEditorState) managedManifest = manifestFile;
        else privateWrites.push(manifestFile);
      } else privateWrites.push(file);
    }
    const versions = await this.commitPrivateWrites(privateWrites, managedManifest);
    for (const [index, resourceId] of mediaIndexes) {
      if (!versions[index]) throw new BackupIntegrityError('Target storage returned no version for restored media');
      this.mediaRecord(resourceId).savedVersion = versions[index];
    }
  }

  private async commitPrivateWrites(privateWrites: readonly ISiteArchiveObjectWrite[], managedManifest: ISiteArchiveObjectWrite | null): Promise<string[]> {
    const current = managedManifest ? await this.cfg.s3.getBytes(managedManifest.bucket, managedManifest.key) : null;
    if (managedManifest && current && sha256Hex(current.bytes) !== sha256Hex(managedManifest.bytes)) {
      throw new BackupConfigError('Site archive conflicts with an existing target object', { status: 409 });
    }
    const versions = await this.writes.putMany(privateWrites);
    if (managedManifest && !current) await this.cfg.s3.putSiteFile(managedManifest);
    return versions;
  }

  private mediaRecord(resourceId: string): IRestoredMedia {
    const stored = this.restoredMedia.get(resourceId) ?? { savedVersion: '' };
    this.restoredMedia.set(resourceId, stored);
    return stored;
  }

  async releasePublicFiles(db: ISqlDatabase): Promise<void> {
    if (!this.publicFiles.length) return;
    const ids = JSON.stringify(this.publicFiles.map((file) => file.media.resourceId));
    const { results } = await db.prepare(`SELECT p.resource_id,p.incarnation,p.operation_id,p.copy_digest,p.public_url,s.sha256,s.final_key
      FROM media_resource_publications p JOIN media_saved_resources s USING (project_id,resource_id,incarnation)
      WHERE p.project_id=? AND p.resource_id IN (SELECT value FROM json_each(?))`)
      .bind(this.project, ids).all<{ resource_id: string; incarnation: string; operation_id: string; copy_digest: string; public_url: string; sha256: string; final_key: string }>();
    const approvals = new Map(results.map((row) => [row.resource_id, row]));
    const files = this.publicFiles.map(({ media, url, ...file }) => {
      const approval = approvals.get(media.resourceId);
      if (!approval || approval.public_url !== url || approval.incarnation !== media.incarnation
        || approval.sha256 !== media.sha256 || approval.final_key !== media.finalKey) throw new BackupIntegrityError('Missing approval for restored public media');
      return { approval, file: { ...file, cacheControl: 'public, max-age=31536000, immutable' } };
    });
    const versions = await this.writes.putMany(files.map(({ file }) => file));
    const written = JSON.stringify(files.map(({ approval }, index) => {
      const version = versions[index];
      if (!version) throw new BackupIntegrityError('Target storage returned no version for restored public media');
      return { ...approval, version };
    }));
    await db.batch([
      db.prepare(`UPDATE media_resource_publications SET state='published',
        public_version=j.value->>'$.version',request_digest=copy_digest FROM json_each(?) j
        WHERE project_id=? AND operation_id=j.value->>'$.operation_id' AND state='sealed'`).bind(written, this.project),
      db.prepare(`INSERT INTO project_io_assert(required)
        SELECT NULL FROM json_each(?) j LEFT JOIN media_resource_publications p
        ON p.project_id=? AND p.operation_id=j.value->>'$.operation_id'
        WHERE p.state IS NOT 'published' OR p.public_version IS NOT j.value->>'$.version' LIMIT 1`).bind(written, this.project),
    ]);
  }

  get source(): ISiteMediaSource | null {
    return this.layout.binding ? { key: this.layout.binding.source_key, generation: this.layout.binding.source_generation } : null;
  }
}
