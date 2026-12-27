// Architectural invariants for `mosetta-site-v2` single-site portability archives:
// - Produces and verifies self-contained `.tar.gz` archives (`manifest.json` + `content/` + `media/`
//   + optional `db/app.sql`) with per-file SHA-256 verification before writing any restored bytes.
// - Strictly excludes `SECRETS_KEY`, host environment secrets, staging uploads (`__mosetta_media__/staging/`),
//   and all other projects' buckets/databases (instance backups use `mosetta-backup-v1` instead).
// - Blob GC runs ONLY via explicit `--prune-blobs`, never in the background during import/restore.
import { gzipTar } from '@mosetta/tar/stream';
import type { ITarEntry } from '@mosetta/tar';
import { SqlContentManifest } from '@mosetta/tenancy';
import type { ISqlDatabase } from '@mosetta/tenancy';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import { assertArchivePath, assertProjectId, verifySiteArchive } from './siteArchiveVerification';
import { BackupConfigError, BackupIntegrityError } from './errors';
import { SITE_ARCHIVE_FORMAT, sha256Hex } from './siteArchiveFormat';
import type { ISiteArchiveFileRecord, ISiteArchiveManifest } from './siteArchiveFormat';

import { SITE_REGISTRY_PATH, SiteRegistryState } from './siteRegistryState';
import { rebaseSiteArchive } from './siteArchiveRebase';
import { SITE_MEMORY_PATH, SiteArchiveMemory } from './siteArchiveMemory';
import { SiteArchiveObjects } from './siteArchiveObjects';
import type { ISiteArchiveBucket } from './siteArchiveObjects';

export interface IProjectArchiveSource {
  readonly id: string;
  readonly subdomain: string;
  readonly namespace: string;
  readonly palettes?: readonly string[];
}

export interface ISiteArchiveDatabase {
  registryDatabase(): ISqlDatabase;
  listProjects?(): Promise<IProjectArchiveSource[]>;
  dumpNamespace?(namespace: string): Promise<Uint8Array | null>;
  restoreNamespace?(namespace: string, bytes: Uint8Array): Promise<void>;
}

export interface ISitePortabilityConfig {
  readonly s3: ISiteArchiveBucket;
  readonly projectsBucket: string;
  readonly cdnBucket: string;
  readonly sqld: ISiteArchiveDatabase;
  readonly mediaBytesMatchType: (bytes: Uint8Array, contentType: string) => boolean;
  readonly sqlContentManifests?: boolean;
  readonly internalDatabase?: (projectId: string) => IDatabaseRpc | null;
  readonly now?: () => Date;
}

export interface ISiteExportResult {
  readonly manifest: ISiteArchiveManifest;
  readonly archiveBytes: Uint8Array<ArrayBuffer>;
}

export interface ISiteExportStream {
  readonly manifest: ISiteArchiveManifest;
  readonly archiveStream: ReadableStream<Uint8Array<ArrayBuffer>>;
}

export interface ISiteImportResult {
  readonly manifest: ISiteArchiveManifest;
  readonly targetProjectId: string;
  readonly contentFilesRestored: number;
  readonly mediaFilesRestored: number;
  readonly appDatabaseRestored: boolean;
  readonly editorStateRestored: boolean;
}

interface IManifestOverride {
  readonly bytes: Uint8Array;
  readonly etag: string;
  readonly bootstrap?: { bucket: string; key: string; digest: string; etag: string };
}

const ENCODER = new TextEncoder();

/**
 * Open-protocol single-site exporter and importer producing self-contained `.tar.gz` archives
 * (`manifest.json` + `content/` + `media/` + optional `db/app.sql`), with zero host secrets.
 */
export class SitePortabilityService {
  private readonly cfg: ISitePortabilityConfig;

  private readonly now: () => Date;

  constructor(config: ISitePortabilityConfig) {
    if (!config.projectsBucket?.trim() || !config.cdnBucket?.trim()) {
      throw new BackupConfigError('SitePortabilityService requires projectsBucket and cdnBucket');
    }
    this.cfg = config;
    this.now = config.now ?? (() => new Date());
  }

  /** Exports a single site (by subdomain or project ID) into a verified `.tar.gz` archive. */
  async exportSite(subdomainOrProjectId: string): Promise<ISiteExportResult> {
    const projects = await this.cfg.sqld.listProjects?.() ?? [];
    const project = projects.find((p) => p.subdomain === subdomainOrProjectId || p.id === subdomainOrProjectId);
    if (!project) {
      throw new BackupConfigError(`Site "${subdomainOrProjectId}" not found in registry`);
    }
    const { manifest, archiveStream } = await this.exportProject(project);
    return { manifest, archiveBytes: new Uint8Array(await new Response(archiveStream).arrayBuffer()) };
  }

  /** Exports an already resolved project without listing the installation or materializing the archive. */
  async exportProject(project: IProjectArchiveSource): Promise<ISiteExportStream> {
    assertProjectId(project.id);
    const db = this.cfg.sqld.registryDatabase();
    const state = await SiteRegistryState.read(db, project.id);
    const objects = await SiteArchiveObjects.open(this.cfg, db, { state, sourceProject: project.id, targetProject: project.id });

    const entries: ITarEntry[] = [];
    const files: ISiteArchiveFileRecord[] = [];
    const seen = new Map<string, Uint8Array>();
    const pushFile = (path: string, data: Uint8Array, contentType?: string): void => {
      assertArchivePath(path);
      const old = seen.get(path);
      if (old) {
        if (sha256Hex(old) !== sha256Hex(data)) throw new BackupIntegrityError('Site objects changed during export');
        return;
      }
      seen.set(path, data);
      entries.push({ name: path, data });
      files.push({ path, bytes: data.byteLength, sha256: sha256Hex(data), ...(contentType ? { contentType } : {}) });
    };

    const blobKeys = state.rows.has('project_content_heads')
      ? new Set(['project_content_versions', 'project_content_drafts']
        .flatMap((table) => (state.rows.get(table) ?? []).map((row) => String(row.blob_key))))
      : null;
    await objects.exportFiles(pushFile, blobKeys);
    if (objects.hasManagedManifest) state.assertManifestHead(seen.get('content/manifest.json'));
    const appSql = await this.cfg.sqld.dumpNamespace?.(`app-${project.id}`) ?? null;
    if (appSql) {
      pushFile('db/app.sql', appSql);
    }
    if (state.records.length) {
      state.validate(seen, project.id, this.cfg.mediaBytesMatchType);
      pushFile(SITE_REGISTRY_PATH, ENCODER.encode(JSON.stringify({ version: 1, records: state.records })));
    }

    const memory = new SiteArchiveMemory(this.cfg.internalDatabase);
    const documents = await memory.read(project.id, state);
    if (documents.length) pushFile(SITE_MEMORY_PATH, ENCODER.encode(JSON.stringify(documents)));
    const end = await SiteRegistryState.read(db, project.id);
    if (JSON.stringify(end.records) !== JSON.stringify(state.records)) throw new BackupIntegrityError('Site editor changed during export');
    if (documents.length && JSON.stringify(documents) !== JSON.stringify(await memory.read(project.id, end))) {
      throw new BackupIntegrityError('Project memory changed during export');
    }
    const manifest: ISiteArchiveManifest = {
      format: SITE_ARCHIVE_FORMAT,
      exportedAt: this.now().toISOString(),
      projectId: project.id,
      subdomain: project.subdomain,
      namespace: project.namespace,
      palettes: project.palettes ?? [],
      hasAppDatabase: appSql !== null,
      hasEditorState: state.records.length > 0,
      files,
    };

    const allEntries: ITarEntry[] = [
      { name: 'manifest.json', data: ENCODER.encode(`${JSON.stringify(manifest, null, 2)}\n`) },
      ...entries,
    ];
    return { manifest, archiveStream: gzipTar(allEntries) };
  }

  /** Verifies SHA-256 checksums of a `.tar.gz` site archive and imports content, media, and app DB into `targetProjectId`. */
  async importSite(
    archiveBytes: Uint8Array,
    options?: { readonly targetProjectId?: string },
  ): Promise<ISiteImportResult> {
    const archive = await verifySiteArchive(archiveBytes, options?.targetProjectId, this.cfg.mediaBytesMatchType);
    const { byName, manifest, targetProjectId } = archive;
    const db = this.cfg.sqld.registryDatabase();
    const state = await this.rebaseTarget(db, archive);
    const objects = manifest.format === SITE_ARCHIVE_FORMAT
      ? await SiteArchiveObjects.open(this.cfg, db, { state, sourceProject: manifest.projectId, targetProject: targetProjectId })
      : SiteArchiveObjects.openLegacy(this.cfg, db, targetProjectId);
    const override = state
      ? await this.manifestOverride(db, { objects, state, project: targetProjectId, bytes: byName.get('content/manifest.json') })
      : await this.assertUnmanagedManifestAllowed(db, objects, targetProjectId, byName.has('content/manifest.json'));
    const app = byName.get('db/app.sql');
    if (app && !this.cfg.sqld.restoreNamespace) throw new BackupIntegrityError('This host cannot restore an application database');
    const appAlreadyRestored = await this.sameTargetApp(targetProjectId, app);
    const pending = this.collectObjects({ manifest, byName }, Boolean(override));
    objects.assertImportFiles(pending.files);
    if (state) await new SiteArchiveMemory(this.cfg.internalDatabase).restore(targetProjectId, state, byName.get(SITE_MEMORY_PATH));
    await objects.putFiles(pending.files, Boolean(state));
    if (app && !appAlreadyRestored) await this.cfg.sqld.restoreNamespace?.(`app-${targetProjectId}`, app);
    if (state) {
      await state.restore(db, { project: targetProjectId, media: objects.restoredMedia, source: objects.source, bootstrapManifest: override?.bootstrap });
      await objects.releasePublicFiles(db);
      if (override) await this.publishManifest(db, { objects, state, override, project: targetProjectId });
    }

    return {
      manifest,
      targetProjectId,
      contentFilesRestored: pending.contentFilesRestored,
      mediaFilesRestored: pending.mediaFilesRestored,
      appDatabaseRestored: Boolean(app),
      editorStateRestored: Boolean(state),
    };
  }

  private async rebaseTarget(db: ISqlDatabase, archive: Awaited<ReturnType<typeof verifySiteArchive>>): Promise<SiteRegistryState | null> {
    const { state, targetProjectId, manifest, byName } = archive;
    if (!state) return null;
    const target = await db.prepare('SELECT COALESCE(namespace, subdomain) AS namespace FROM projects WHERE id=?')
      .bind(targetProjectId).first<{ namespace: string }>();
    if (!target) throw new BackupIntegrityError('Register the target project before importing its editor');
    return rebaseSiteArchive(state, byName, manifest.namespace, target.namespace);
  }

  private async assertUnmanagedManifestAllowed(
    ...args: [db: ISqlDatabase, objects: SiteArchiveObjects, project: string, hasManifest: boolean]
  ): Promise<null> {
    const [db, objects, project, hasManifest] = args;
    if (objects.hasManagedManifest && hasManifest && await new SqlContentManifest(db).readHead(project)) {
      throw new BackupIntegrityError('Managed site manifest requires editor metadata');
    }
    return null;
  }

  private async manifestOverride(
    db: ISqlDatabase, options: { objects: SiteArchiveObjects; state: SiteRegistryState; project: string; bytes?: Uint8Array },
  ): Promise<IManifestOverride | null> {
    const { objects, state, project, bytes } = options;
    objects.assertImportedManifest(state, bytes);
    const marker = bytes ? await objects.manifestImportMarker(db) : null;
    const { bootstrap } = await state.assertTarget(db, project, Boolean(!marker && bytes));
    if (!bytes || (!bootstrap && !marker)) return null;
    const digest = sha256Hex(bytes);
    const head = await new SqlContentManifest(db).readHead(project);
    if (!bootstrap && (marker !== digest || head?.syncedRevision !== 0)) return null;
    const etag = head?.manifestEtag;
    if (!etag || !this.cfg.s3.replaceSiteFile) throw new BackupIntegrityError('The initial target manifest cannot be replaced safely');
    state.assertManifestHead(bytes);
    return { bytes, etag, ...(bootstrap ? { bootstrap: { ...objects.manifestLocation, digest, etag } } : {}) };
  }

  private async publishManifest(
    db: ISqlDatabase, options: { objects: SiteArchiveObjects; state: SiteRegistryState; project: string; override: IManifestOverride },
  ): Promise<void> {
    const { objects, state, project, override } = options;
    const content = new SqlContentManifest(db);
    const head = await content.readHead(project);
    if (head?.generation !== state.rows.get('project_content_heads')?.[0]?.generation || !head) {
      throw new BackupIntegrityError('Target content changed before the imported manifest could be published');
    }
    const version = await objects.replaceManifest(override.bytes, override.etag);
    await content.markManifestSynced(project, head.revision, version);
  }

  private collectObjects(
    archive: { manifest: ISiteArchiveManifest; byName: Map<string, Uint8Array> },
    deferManifest: boolean,
  ): {
    files: { path: string; bytes: Uint8Array; contentType?: string }[];
    contentFilesRestored: number;
    mediaFilesRestored: number;
  } {
    const { manifest, byName } = archive;
    const types = new Map(manifest.files.map(({ path, contentType }) => [path, contentType]));
    let contentFilesRestored = 0;
    let mediaFilesRestored = 0;
    const files = [];
    for (const [path, bytes] of byName) {
      const content = path.startsWith('content/');
      if (!content && !path.startsWith('media/')) continue;
      if (!(deferManifest && path === 'content/manifest.json')) {
        files.push({ path, bytes, contentType: types.get(path) ?? (path.startsWith('content/blobs/') ? 'application/json' : undefined) });
      }
      if (content) contentFilesRestored++;
      else mediaFilesRestored++;
    }
    return { files, contentFilesRestored, mediaFilesRestored };
  }

  private async sameTargetApp(target: string, app?: Uint8Array): Promise<boolean> {
    if (!app) return false;
    const current = await this.cfg.sqld.dumpNamespace?.(`app-${target}`);
    if (current && sha256Hex(current) !== sha256Hex(app)) throw new BackupIntegrityError('Target already has a different application database');
    return Boolean(current);
  }
}
