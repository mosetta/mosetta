import { encodeKey, safeStoreKey } from '@mosetta/stores';
import type { ISqlDatabase } from '@mosetta/sqlite-http';
import { BackupIntegrityError } from './errors';
import type { ISitePortabilityConfig } from './siteArchive';
import { SiteArchiveWrites } from './siteArchiveWrites';
import { SiteRegistryState } from './siteRegistryState';
import type { IPortableMediaRow, IRestoredMedia, ISiteMediaSource } from './siteRegistryState';

interface IBinding {
  endpoint: string; private_bucket: string; private_prefix: string; public_bucket: string; public_prefix: string; public_base: string;
  source_key: string; source_generation: number;
}
interface IStoragePlane { bucket: string; prefix: string }
interface ILayout { content: IStoragePlane; media: IStoragePlane; binding: IBinding | null }
interface IPublicFile { bucket: string; key: string; bytes: Uint8Array; contentType: string; url: string; media: IPortableMediaRow }
type TObjectDestination = { bucket: string; key: string; media?: IPortableMediaRow; public?: boolean; sealed?: boolean };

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

  async exportFiles(push: (path: string, bytes: Uint8Array, type?: string) => void): Promise<void> {
    for (const kind of ['content', 'media'] as const) {
      const { bucket, prefix } = this.layout[kind];
      for (const item of await this.cfg.s3.listAll(bucket, prefix)) {
        const relative = item.key.slice(prefix.length);
        if (!relative || relative.startsWith('__mosetta_media__/')
          || (kind === 'content' && relative === 'manifest.json' && this.hasManagedManifest)) continue;
        const path = `${kind}/${relative}`;
        if (this.paths.has(path)) continue;
        const body = await this.cfg.s3.getBytes(bucket, item.key);
        if (!body) throw new BackupIntegrityError('Project objects changed during export');
        push(path, body.bytes, body.contentType);
      }
    }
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
    for (const [name, object] of this.paths) {
      const media = object.media!;
      const downloaded = await this.cfg.s3.getBytes(object.bucket, object.key);
      // A sealed release has durable approval and may still be waiting for its first public write.
      const bytes = downloaded?.bytes ?? (object.sealed ? saved.get(media.resourceId) : undefined);
      if (!bytes) throw new BackupIntegrityError('Saved or published media is missing from its bound store');
      if (!object.public) saved.set(media.resourceId, bytes);
      push(name, bytes, media.type);
    }
  }

  async put(path: string, bytes: Uint8Array, contentType?: string): Promise<void> {
    const mapped = this.paths.get(path);
    const content = path.startsWith('content/');
    const plane = this.layout[content ? 'content' : 'media'];
    const target = mapped ?? { bucket: plane.bucket, key: plane.prefix + path.slice(content ? 8 : 6) };
    if (!mapped?.media) {
      const file = { bucket: target.bucket, key: target.key, bytes, contentType };
      if (path === 'content/manifest.json' && this.hasManagedManifest) {
        await this.cfg.s3.putSiteFile({ ...file, cacheControl: 'no-cache' });
      } else await this.writes.put(file);
      return;
    }
    const media = mapped.media;
    const record = this.restoredMedia.get(media.resourceId) ?? { savedVersion: '' };
    if (mapped.public) {
      const url = this.layout.binding!.public_base.replace(/\/*$/, '/') + encodeKey(media.finalKey);
      record.publicUrl = url;
      this.publicFiles.push({ bucket: target.bucket, key: target.key, bytes, contentType: media.type, url, media });
    } else {
      record.savedVersion = await this.writes.put({ bucket: target.bucket, key: target.key, bytes, contentType: media.type, cacheControl: 'private, no-store' });
      if (!record.savedVersion) throw new BackupIntegrityError('Target storage returned no version for restored media');
    }
    this.restoredMedia.set(media.resourceId, record);
  }

  async releasePublicFiles(db: ISqlDatabase): Promise<void> {
    for (const file of this.publicFiles) {
      const approval = await db.prepare(`SELECT p.operation_id,p.copy_digest,p.public_url FROM media_resource_publications p
        JOIN media_saved_resources s ON s.project_id=p.project_id AND s.resource_id=p.resource_id AND s.incarnation=p.incarnation
        WHERE p.project_id=? AND p.resource_id=? AND p.incarnation=? AND s.sha256=? AND s.final_key=?`)
        .bind(this.project, file.media.resourceId, file.media.incarnation, file.media.sha256, file.media.finalKey)
        .first<{ operation_id: string; copy_digest: string; public_url: string }>();
      if (!approval || approval.public_url !== file.url) throw new BackupIntegrityError('Missing approval for restored public media');
      const version = await this.writes.put({ ...file, cacheControl: 'public, max-age=31536000, immutable' });
      if (!version) throw new BackupIntegrityError('Target storage returned no version for restored public media');
      await db.batch([
        db.prepare(`UPDATE media_resource_publications SET state='published',public_version=?,request_digest=?
          WHERE project_id=? AND resource_id=? AND operation_id=? AND state='sealed'`)
          .bind(version, approval.copy_digest, this.project, file.media.resourceId, approval.operation_id),
        db.prepare(`INSERT INTO project_io_assert(required) SELECT NULL WHERE NOT EXISTS (SELECT 1 FROM media_resource_publications
          WHERE project_id=? AND resource_id=? AND operation_id=? AND public_version=? AND state='published')`)
          .bind(this.project, file.media.resourceId, approval.operation_id, version),
      ]);
    }
  }

  get source(): ISiteMediaSource | null {
    return this.layout.binding ? { key: this.layout.binding.source_key, generation: this.layout.binding.source_generation } : null;
  }
}
