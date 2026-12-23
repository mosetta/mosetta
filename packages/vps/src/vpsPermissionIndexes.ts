import { ProjectPermissionCatalogues } from '@mosetta/host-platform/permissions';
import type { TPermissionIndexCheck } from '@mosetta/host-platform/permissions';
import type { VpsDatabaseRegistry } from './vpsDatabaseRegistry';
import type { IStoreConnector } from '@mosetta/stores';
import type { ISqlDatabase } from '@mosetta/tenancy';
import type { IVpsResolvedConfig } from './vpsEnvConfig';

const PREFIX = /^projects\/[a-z0-9][a-z0-9-]*\/$/;

// Only the host's own managed stores can use this path. An external provider,
// alternate credential or non-canonical prefix still goes through its connector.
function localIndex(cfg: IVpsResolvedConfig, provider: IStoreConnector): [string, string] | undefined {
  const c = provider.connector;
  if (provider.store === 'public-code' && c.transport === 'web' && c.url.startsWith(cfg.codeOrigin + '/')) {
    const prefix = c.url.slice(cfg.codeOrigin.length + 1);
    if (PREFIX.test(prefix)) return [cfg.codeBucket, prefix + 'index.json'];
  }
  if (provider.store === 'private-code' && c.transport === 's3' && c.endpoint === cfg.s3ProviderEndpoint + '/'
    && c.bucket === cfg.codePrivateBucket && c.prefix && PREFIX.test(c.prefix)
    && cfg.s3Credentials && c.credentials && c.credentials.accessKeyId === cfg.s3Credentials.accessKeyId
    && c.credentials.secretAccessKey === cfg.s3Credentials.secretAccessKey) {
    return [cfg.codePrivateBucket, c.prefix + 'index.json'];
  }
  return undefined;
}

/** No permission decision is cached here. Validate the exact index versions in
 * one current primary snapshot. A miss re-enters the ordinary store protocol. */
export class VpsPermissionIndexes extends ProjectPermissionCatalogues {
  static readonly matchStatement = `
      SELECT count(*) AS matched FROM json_each(?) AS expected
      JOIN vps_mutable_objects o ON o.bucket = json_extract(expected.value, '$[0]')
       AND o.object_key = json_extract(expected.value, '$[1]')
       AND o.etag = json_extract(expected.value, '$[2]') AND o.body IS NOT NULL
    `;

  constructor(
    private readonly cfg: IVpsResolvedConfig,
    private readonly database: () => ISqlDatabase | undefined,
    fetchImpl?: typeof fetch,
  ) {
    super(fetchImpl);
  }

  protected override async validateIndexes(items: readonly { provider: IStoreConnector; etag: string }[]): Promise<boolean> {
    return VpsPermissionIndexes.matches(this.cfg, this.database(), items);
  }

  static forAuthorization(cfg: IVpsResolvedConfig, registry: Pick<VpsDatabaseRegistry, 'strongRegistryDb' | 'withResourceDatabase'>): TPermissionIndexCheck | undefined {
    const db = registry.strongRegistryDb;
    if (!db || !registry.withResourceDatabase || cfg.env.S3_MUTABLE_OBJECTS_SQL !== '1') return undefined;
    return items => VpsPermissionIndexes.matches(cfg, db, items);
  }

  private static async matches(
    cfg: IVpsResolvedConfig, db: ISqlDatabase | undefined, items: Parameters<TPermissionIndexCheck>[0],
  ): Promise<boolean> {
    if (!db || cfg.env.S3_MUTABLE_OBJECTS_SQL !== '1' || !items.length || items.length > 64) return false;
    const wanted = [];
    for (const { provider, etag } of items) {
      const target = localIndex(cfg, provider);
      if (!target || !/^"[^"\r\n,]{1,256}"$/.test(etag)) return false;
      wanted.push([...target, etag]);
    }
    const row = await db.prepare(VpsPermissionIndexes.matchStatement).bind(JSON.stringify(wanted)).first<{ matched: number }>();
    return row?.matched === wanted.length;
  }
}
