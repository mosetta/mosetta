import { IdentityError } from '@mosetta/identity';
import { SqlRegistry } from '../sql';
import type { ISqlDatabase } from '../sql';
import { SqlProjectResourceCatalogues } from '../resources/sqlCatalogue';
import { SqlResourceOwnership } from '../resources/sqlOwnership';
import type { IResourceOwnershipRow } from '../resources/sqlOwnership';
import type { TPlatformIo } from '../identity/sqlPlatformGuard';
import type { IProjectTemplateSource, IProjectTemplateEntry } from './model';

/** Selectors come from trusted Root configuration. No R2 inventory or orphan adoption. */
export class SqlProjectTemplateSources {
  constructor(private readonly db: ISqlDatabase, private readonly io: TPlatformIo) {}

  async select(subdomain: string, manifest?: readonly IProjectTemplateEntry[]): Promise<IProjectTemplateSource> {
    const project = await this.io(()=>new SqlRegistry(this.db).bySubdomain(subdomain));
    if (!project) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const source = await this.io(()=>new SqlProjectResourceCatalogues(this.db).source(project.id));
    if (source.project.status !== 'active' || source.project.ready !== true || !source.sourceKey) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const { results } = await this.io(()=>this.db.prepare(`SELECT * FROM resource_ownership WHERE project_id=? AND kind IN ('pages','prefabs')
      AND state='live' AND scope_id IS NOT NULL AND active_operation_id IS NULL ORDER BY kind,lookup_key,resource_id`).bind(project.id).all<IResourceOwnershipRow>());
    if (results.length > 128) throw new IdentityError('IDENTITY_UNAVAILABLE');
    let ownership = results.map(SqlResourceOwnership.of);
    if (manifest) {
      if (!manifest.length || manifest.length > 128 || new Set(manifest.map(one=>one.kind + '/' + one.name)).size !== manifest.length || manifest.some(one=>!['pages', 'prefabs'].includes(one.kind) || !/^[a-z][A-Za-z0-9]*$/.test(one.name))) throw new IdentityError('INVALID_CONFIG');
      ownership = manifest.map(one=>{
        const row = ownership.find(row=>row.kind === one.kind && row.lookupKey === one.kind + '/' + one.name); if (!row) throw new IdentityError('IDENTITY_UNAVAILABLE'); return row;
      });
    }
    return { source, ownership, ...(manifest ? { manifest: structuredClone(manifest) } : {}) };
  }
}

/** JSON snapshots are Root-generated immutable data, never an HTTP authorization object. */
export const TEMPLATE_SOURCE_GUARD = `EXISTS(SELECT 1 FROM projects tp JOIN project_resource_catalogues tc ON tc.project_id=tp.id
 WHERE tp.id=json_extract(?, '$.source.project.id') AND tp.status='active' AND tp.ready=1
 AND COALESCE(tp.namespace,tp.subdomain)=json_extract(?, '$.source.project.namespace') AND tp.storage_prefix=json_extract(?, '$.source.project.storage.prefix')
 AND tp.storage_bucket IS json_extract(?, '$.source.project.storage.bucket')
 AND tc.source_key=json_extract(?, '$.source.sourceKey') AND tc.source_generation=json_extract(?, '$.source.sourceGeneration'))
 AND NOT EXISTS(SELECT 1 FROM json_each(json_extract(?, '$.ownership')) expected WHERE NOT EXISTS(
   SELECT 1 FROM resource_ownership r WHERE r.project_id=json_extract(expected.value,'$.projectId')
   AND r.resource_id=json_extract(expected.value,'$.resourceId') AND r.incarnation=json_extract(expected.value,'$.incarnation')
   AND r.kind=json_extract(expected.value,'$.kind') AND r.lookup_key=json_extract(expected.value,'$.lookupKey')
   AND r.scope_id=json_extract(expected.value,'$.scopeId') AND r.access_version=json_extract(expected.value,'$.accessVersion')
   AND r.state='live' AND r.active_operation_id IS NULL))`;
export const templateSourceValues = (snapshot: IProjectTemplateSource): readonly unknown[]=>Array(7).fill(JSON.stringify(snapshot));
