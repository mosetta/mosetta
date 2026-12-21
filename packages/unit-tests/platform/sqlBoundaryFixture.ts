import type { DatabaseSync } from 'node:sqlite';
import { bindSqlite } from '@mosetta/sql/sqlite';
import { ProjectInternalDatabase } from '@mosetta/workerd/database';
import type { IProjectDatabaseNamespace } from '@mosetta/workerd/database';
import type { IDatabaseRpc } from '../../server-action/src/server/database';

// The fixture owns the connection. Adapt only the Durable Object storage boundary,
// so migrations, transaction handling and RPC result shapes use the production adapter.
export function rpcOf(db: DatabaseSync): IDatabaseRpc {
  const { sql, transaction } = bindSqlite(db);
  return new ProjectInternalDatabase({ storage: { sql, transactionSync: transaction } }, {});
}

export function namespaceOf(db: DatabaseSync, expected: string): IProjectDatabaseNamespace {
  const rpc = rpcOf(db);
  return {
    idFromName(name) {
      if (name !== expected) throw new Error('Unexpected object name');
      return name;
    },
    get: () => rpc,
  };
}
