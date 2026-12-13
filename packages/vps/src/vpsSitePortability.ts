import { HranaShardRouter } from '@mosetta/sqlite-http';
import {
  S3BackupBucketClient,
  SitePortabilityService,
  SqldDumpClient,
} from '@mosetta/backup/runtime';
import type { ISitePortabilityHere } from '@mosetta/host-platform/platform';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { IProjectRecord } from '@mosetta/tenancy';
import { optStr } from './vpsEnvConfig';
import type { IVpsResolvedConfig } from './vpsTypes';

export interface IVpsSitePortabilityOptions {
  readonly config: IVpsResolvedConfig;
  readonly fetchImpl: typeof fetch;
  readonly internalDatabase?: (projectId: string) => IDatabaseRpc | null;
  readonly onPublicProjectInvalidated?: (subdomain: string) => void;
}

/** Builds a portable per-project `.tar.gz` export/import handler backed by VPS S3 + `sqld`. */
export function createVpsSitePortabilityFor(
  options: IVpsSitePortabilityOptions,
): (project: IProjectRecord) => ISitePortabilityHere | null {
  const { config, fetchImpl, onPublicProjectInvalidated } = options;
  const { env } = config;
  const localSql = optStr(env.SQLD_URL);
  const primarySql = optStr(env.SQLD_PRIMARY_URL);
  const sqldUrl = primarySql ?? localSql;
  const usePrimaryNamespaces = Boolean(primarySql && primarySql !== localSql);
  if (!config.s3Credentials || !sqldUrl) {
    return () => null;
  }

  const modeRaw = optStr(env.SQLD_NAMESPACE_MODE);
  const namespaceMode = modeRaw === 'header' || modeRaw === 'subdomain' || modeRaw === 'path' ? modeRaw : undefined;

  const service = new SitePortabilityService({
    s3: new S3BackupBucketClient({
      endpoint: config.s3InternalEndpoint,
      credentials: config.s3Credentials,
      region: config.s3Region,
      fetch: fetchImpl,
    }),
    projectsBucket: config.projectsBucket,
    cdnBucket: config.cdnBucket,
    sqlContentManifests: env.S3_MUTABLE_OBJECTS_SQL === '1',
    internalDatabase: options.internalDatabase,
    sqld: new SqldDumpClient({
      url: sqldUrl,
      shardRouter: HranaShardRouter.parse(env.SQLD_SHARDS),
      // A replica cannot distinguish an absent tenant database from a namespace it has not received.
      namespaceUrl: usePrimaryNamespaces ? sqldUrl : optStr(env.SQLD_NAMESPACE_URL),
      namespaceMode: usePrimaryNamespaces ? 'header' : namespaceMode,
      adminUrl: optStr(env.SQLD_ADMIN_URL),
      authToken: optStr(env.SQLD_AUTH_TOKEN),
      adminAuthToken: optStr(env.SQLD_ADMIN_AUTH_TOKEN),
      fetch: fetchImpl,
    }),
  });

  return (project: IProjectRecord): ISitePortabilityHere => ({
    async exportSite() {
      const exported = await service.exportProject(project);
      return {
        archiveStream: exported.archiveStream,
        filename: `${project.subdomain}.mosetta-site.tar.gz`,
      };
    },
    async importSite(archiveBytes: Uint8Array) {
      const imported = await service.importSite(archiveBytes, { targetProjectId: project.id });
      onPublicProjectInvalidated?.(project.subdomain);
      return {
        targetProjectId: imported.targetProjectId,
        sourceSubdomain: imported.manifest.subdomain,
        contentFilesRestored: imported.contentFilesRestored,
        mediaFilesRestored: imported.mediaFilesRestored,
        appDatabaseRestored: imported.appDatabaseRestored,
        editorStateRestored: imported.editorStateRestored,
      };
    },
  });
}
