import type { IDevSiteArchiveMetadata } from '@mosetta/host-platform/site-archive';
import { memorySchemas } from './devMemoryPlan';
import type { IMemoryState } from './devMemoryPlan';
import { DevProjectMemoryFailure } from './errors';
import type { ISqlStorage } from './nodeSqlStorage';

/** Initialise the root and archive documents together, only for a newly created memory database. */
export function initializeDevMemory(storage: ISqlStorage, root: string, archive?: IDevSiteArchiveMetadata): void {
  storage.transaction(() => {
    const state = storage.sql.exec<IMemoryState>('SELECT root,active FROM dev_memory_state WHERE id=1').toArray()[0];
    if (state) {
      if (state.root !== root) throw new DevProjectMemoryFailure(503, 'LOCAL_MEMORY_UNCERTAIN');
      return;
    }
    storage.sql.exec('INSERT INTO dev_memory_state(id,root,active) VALUES(1,?,NULL)', root);
    for (const { id, title } of archive?.scopes ?? []) {
      storage.sql.exec('INSERT INTO dev_memory_scopes(id,title) VALUES(?,?)', id, title);
    }
    storage.sql.exec('INSERT OR IGNORE INTO dev_memory_scopes(id,title) VALUES(\'common\',\'Common\')');
    for (const entry of archive?.memory ?? []) {
      memorySchemas[entry.kind].parse(JSON.parse(entry.body));
      storage.sql.exec(`INSERT INTO dev_memory_documents(resource_id,incarnation,access_version,kind,lookup_key,scope_id,state,rev,body)
        VALUES(?,?,?,?,?,?,'live',?,?)`,
      entry.resourceId, entry.incarnation, entry.accessVersion, entry.kind, entry.lookupKey, entry.scopeId, entry.rev, entry.body);
    }
  });
}
