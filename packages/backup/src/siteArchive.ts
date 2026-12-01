// Architectural invariants for `mosetta-site-v1` single-site portability archives:
// - Produces and verifies self-contained `.tar.gz` archives (`manifest.json` + `content/` + `media/`
//   + optional `db/app.sql`) with per-file SHA-256 verification before writing any restored bytes.
// - Strictly excludes `SECRETS_KEY`, host environment secrets, staging uploads (`__mosetta_media__/staging/`),
//   and all other projects' buckets/databases (instance backups use `mosetta-backup-v1` instead).
// - Blob GC runs ONLY via explicit `--prune-blobs`, never in the background during import/restore.
import { gunzip, gzip, parseTar, writeTar } from '@mosetta/tar';
import type { ITarEntry } from '@mosetta/tar';
import { BackupConfigError, BackupIntegrityError } from './errors';
import { SITE_ARCHIVE_FORMAT, sha256Hex } from './manifest';
import type { ISiteArchiveFileRecord, ISiteArchiveManifest } from './manifest';
import type { S3BackupBucketClient } from './s3BucketClient';
import type { SqldDumpClient } from './sqldDumpClient';

export interface ISitePortabilityConfig {
  readonly s3: S3BackupBucketClient;
  readonly projectsBucket: string;
  readonly cdnBucket: string;
  readonly sqld: SqldDumpClient;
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
}

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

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

    const entries: ITarEntry[] = [];
    const files: ISiteArchiveFileRecord[] = [];
    const pushFile = (path: string, data: Uint8Array): void => {
      entries.push({ name: path, data });
      files.push({ path, bytes: data.byteLength, sha256: sha256Hex(data) });
    };

    const contentPrefix = `projects/${project.id}/`;
    const contentObjs = await this.cfg.s3.listAll(this.cfg.projectsBucket, contentPrefix);
    for (const obj of contentObjs) {
      const rel = obj.key.slice(contentPrefix.length);
      if (!rel || rel.startsWith('__mosetta_media__/staging/')) continue;
      const downloaded = await this.cfg.s3.getBytes(this.cfg.projectsBucket, obj.key);
      if (!downloaded) continue;
      pushFile(`content/${rel}`, downloaded.bytes);
    }

    const mediaPrefix = `projects/${project.id}/`;
    const mediaObjs = await this.cfg.s3.listAll(this.cfg.cdnBucket, mediaPrefix);
    for (const obj of mediaObjs) {
      const rel = obj.key.slice(mediaPrefix.length);
      if (!rel) continue;
      const downloaded = await this.cfg.s3.getBytes(this.cfg.cdnBucket, obj.key);
      if (!downloaded) continue;
      pushFile(`media/${rel}`, downloaded.bytes);
    }

    const appSql = await this.cfg.sqld.dumpNamespace(`app-${project.id}`);
    if (appSql) {
      pushFile('db/app.sql', appSql);
    }

    const manifest: ISiteArchiveManifest = {
      format: SITE_ARCHIVE_FORMAT,
      exportedAt: this.now().toISOString(),
      projectId: project.id,
      subdomain: project.subdomain,
      namespace: project.namespace,
      palettes: project.palettes,
      hasAppDatabase: appSql !== null,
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
    const tarBytes = await gunzip(archiveBytes);
    const entries = parseTar(tarBytes);
    const byName = new Map<string, Uint8Array>(entries.map((e) => [e.name, e.data]));

    const manifestRaw = byName.get('manifest.json');
    if (!manifestRaw) {
      throw new BackupIntegrityError('Site archive is missing manifest.json');
    }
    const manifest = JSON.parse(DECODER.decode(manifestRaw)) as ISiteArchiveManifest;
    if (manifest.format !== SITE_ARCHIVE_FORMAT) {
      throw new BackupIntegrityError(`Unsupported site archive format: ${String(manifest.format)}`);
    }

    for (const rec of manifest.files) {
      const data = byName.get(rec.path);
      if (!data) throw new BackupIntegrityError(`Site archive missing file "${rec.path}"`);
      if (sha256Hex(data) !== rec.sha256) {
        throw new BackupIntegrityError(`Site archive SHA-256 mismatch for "${rec.path}"`);
      }
    }

    const targetProjectId = options?.targetProjectId?.trim() || manifest.projectId;
    let contentFilesRestored = 0;
    let mediaFilesRestored = 0;
    let appDatabaseRestored = false;

    for (const rec of manifest.files) {
      const data = byName.get(rec.path)!;
      if (rec.path.startsWith('content/')) {
        const rel = rec.path.slice('content/'.length);
        await this.cfg.s3.putBytes({
          bucket: this.cfg.projectsBucket,
          key: `projects/${targetProjectId}/${rel}`,
          bytes: data,
        });
        contentFilesRestored += 1;
      } else if (rec.path.startsWith('media/')) {
        const rel = rec.path.slice('media/'.length);
        await this.cfg.s3.putBytes({
          bucket: this.cfg.cdnBucket,
          key: `projects/${targetProjectId}/${rel}`,
          bytes: data,
        });
        mediaFilesRestored += 1;
      } else if (rec.path === 'db/app.sql') {
        await this.cfg.sqld.restoreNamespace(`app-${targetProjectId}`, data);
        appDatabaseRestored = true;
      }
    }

    return {
      manifest,
      targetProjectId,
      contentFilesRestored,
      mediaFilesRestored,
      appDatabaseRestored,
    };
  }
}
