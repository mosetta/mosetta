// Architectural invariants for `mosetta-site-v2` single-site portability archives:
// - Produces and verifies self-contained `.tar.gz` archives (`manifest.json` + `content/` + `media/`
//   + optional `db/app.sql`) with per-file SHA-256 verification before writing any restored bytes.
// - Strictly excludes `SECRETS_KEY`, host environment secrets, staging uploads (`__mosetta_media__/staging/`),
//   and all other projects' buckets/databases (instance backups use `mosetta-backup-v1` instead).
// - Blob GC runs ONLY via explicit `--prune-blobs`, never in the background during import/restore.
import { gzip, writeTar } from '@mosetta/tar';
import type { ITarEntry } from '@mosetta/tar';
import { assertArchivePath, assertProjectId, verifySiteArchive } from './siteArchiveVerification';
import { BackupConfigError, BackupIntegrityError } from './errors';
import { SITE_ARCHIVE_FORMAT, sha256Hex } from './manifest';
import type { ISiteArchiveFileRecord, ISiteArchiveManifest } from './manifest';
import type { S3BackupBucketClient } from './s3BucketClient';
import type { SqldDumpClient } from './sqldDumpClient';
import { SITE_REGISTRY_PATH, SiteRegistryState } from './siteRegistryState';
import { SiteArchiveObjects } from './siteArchiveObjects';

export interface ISitePortabilityConfig {
  readonly s3: S3BackupBucketClient;
  readonly projectsBucket: string;
  readonly cdnBucket: string;
  readonly sqld: SqldDumpClient;
  readonly sqlContentManifests?: boolean;
  readonly now?: () => Date;
}

export interface ISiteExportResult {
  readonly manifest: ISiteArchiveManifest;
  readonly archiveBytes: Uint8Array<ArrayBuffer>;
}

export interface ISiteImportResult {
  readonly manifest: ISiteArchiveManifest;
  readonly targetProjectId: string;
  readonly contentFilesRestored: number;
  readonly mediaFilesRestored: number;
  readonly appDatabaseRestored: boolean;
  readonly editorStateRestored: boolean;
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
    const projects = await this.cfg.sqld.listProjects();
    const project = projects.find((p) => p.subdomain === subdomainOrProjectId || p.id === subdomainOrProjectId);
    if (!project) {
      throw new BackupConfigError(`Site "${subdomainOrProjectId}" not found in registry`);
    }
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

    await objects.exportFiles(pushFile);
    if (objects.hasManagedManifest) state.assertManifestHead(seen.get('content/manifest.json'));
    const appSql = await this.cfg.sqld.dumpNamespace(`app-${project.id}`);
    if (appSql) {
      pushFile('db/app.sql', appSql);
    }
    if (state.records.length) {
      state.validate(seen, project.id);
      pushFile(SITE_REGISTRY_PATH, ENCODER.encode(JSON.stringify({ version: 1, records: state.records })));
    }

    const end = await SiteRegistryState.read(db, project.id);
    if (JSON.stringify(end.records) !== JSON.stringify(state.records)) throw new BackupIntegrityError('Site editor changed during export');
    const manifest: ISiteArchiveManifest = {
      format: SITE_ARCHIVE_FORMAT,
      exportedAt: this.now().toISOString(),
      projectId: project.id,
      subdomain: project.subdomain,
      namespace: project.namespace,
      palettes: project.palettes,
      hasAppDatabase: appSql !== null,
      hasEditorState: state.records.length > 0,
      files,
    };

    const allEntries: ITarEntry[] = [
      { name: 'manifest.json', data: ENCODER.encode(`${JSON.stringify(manifest, null, 2)}\n`) },
      ...entries,
    ];
    const archiveBytes = await gzip(writeTar(allEntries));
    return { manifest, archiveBytes };
  }

  /** Verifies SHA-256 checksums of a `.tar.gz` site archive and imports content, media, and app DB into `targetProjectId`. */
  async importSite(
    archiveBytes: Uint8Array,
    options?: { readonly targetProjectId?: string },
  ): Promise<ISiteImportResult> {
    const { byName, manifest, targetProjectId, state } = await verifySiteArchive(archiveBytes, options?.targetProjectId);
    const db = manifest.format === SITE_ARCHIVE_FORMAT ? this.cfg.sqld.registryDatabase() : null;
    if (db && state) await state.assertTarget(db, targetProjectId);
    const objects = db ? await SiteArchiveObjects.open(this.cfg, db, { state, sourceProject: manifest.projectId, targetProject: targetProjectId }) : null;
    objects?.assertImportedManifest(state, byName.get('content/manifest.json'));
    const app = byName.get('db/app.sql');
    const appAlreadyRestored = await this.sameTargetApp(targetProjectId, db ? app : undefined);
    const counts = await this.restoreObjects({ manifest, byName, targetProjectId }, objects);
    if (app && !appAlreadyRestored) await this.cfg.sqld.restoreNamespace(`app-${targetProjectId}`, app);
    if (state && db && objects) {
      await state.restore(db, { project: targetProjectId, media: objects.restoredMedia, source: objects.source });
      await objects.releasePublicFiles(db);
    }

    return {
      manifest,
      targetProjectId,
      ...counts,
      appDatabaseRestored: Boolean(app),
      editorStateRestored: Boolean(state),
    };
  }

  private async restoreObjects(
    archive: { manifest: ISiteArchiveManifest; byName: Map<string, Uint8Array>; targetProjectId: string }, objects: SiteArchiveObjects | null,
  ): Promise<{ contentFilesRestored: number; mediaFilesRestored: number }> {
    const { manifest, byName, targetProjectId } = archive;
    let contentFilesRestored = 0;
    let mediaFilesRestored = 0;
    for (const rec of manifest.files) {
      const content = rec.path.startsWith('content/');
      if (!content && !rec.path.startsWith('media/')) continue;
      const data = byName.get(rec.path)!;
      if (objects) await objects.put(rec.path, data, rec.contentType);
      else if (this.cfg.sqlContentManifests && rec.path === 'content/manifest.json') {
        await this.cfg.s3.putSiteFile({
          bucket: this.cfg.projectsBucket, key: `projects/${targetProjectId}/manifest.json`, bytes: data,
          contentType: rec.contentType, cacheControl: 'no-cache',
        });
      } else await this.cfg.s3.putBytes({
        bucket: content ? this.cfg.projectsBucket : this.cfg.cdnBucket,
        key: `projects/${targetProjectId}/${rec.path.slice(content ? 8 : 6)}`, bytes: data, contentType: rec.contentType,
      });
      if (content) contentFilesRestored++;
      else mediaFilesRestored++;
    }
    return { contentFilesRestored, mediaFilesRestored };
  }

  private async sameTargetApp(target: string, app?: Uint8Array): Promise<boolean> {
    if (!app) return false;
    const current = await this.cfg.sqld.dumpNamespace(`app-${target}`);
    if (current && sha256Hex(current) !== sha256Hex(app)) throw new BackupIntegrityError('Target already has a different application database');
    return Boolean(current);
  }
}
