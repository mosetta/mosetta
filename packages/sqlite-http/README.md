# @mosetta/sqlite-http

Portable SQLite clients with zero runtime dependencies:

- **Hrana HTTP v2 (`@mosetta/sqlite-http` and `@mosetta/sqlite-http/hrana`)**: Pure Web-API (`fetch`) client for `sqld` / `libsql-server` (`/v2/pipeline`), implementing `ISqlDatabase`, `IDatabaseRpc`, atomic batched transactions (`BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`), and `HranaNamespacePool` with optional admin API namespace provisioning (`POST /v1/namespaces/<ns>/create`). Contains zero `node:*` imports.
- **Node.js `node:sqlite` (`@mosetta/sqlite-http/node`)**: `NodeSqliteDatabase`, `NodeSqliteDatabaseRpc`, and `NodeSqliteProjectPool` backed by Node 22+ `DatabaseSync` with WAL mode, `PRAGMA foreign_keys = ON`, and `busy_timeout = 5000`.
- **Migrations (`@mosetta/sqlite-http/migrations`)**: Trigger-aware SQLite statement splitter (`splitSqlStatements`) and atomic idempotent migration runner (`applySqlMigrations`).

## Usage

### Hrana HTTP v2 (`sqld` / `libsql-server`)

```ts
import {
  HranaDatabaseRpc,
  HranaNamespacePool,
  HranaSqlDatabase,
  applySqlMigrations,
} from '@mosetta/sqlite-http';

const db = new HranaSqlDatabase({
  url: 'http://127.0.0.1:8080',
  authToken: process.env.SQLD_TOKEN,
});

await applySqlMigrations(db, [
  { name: '0001_init', sql: 'CREATE TABLE items (id TEXT PRIMARY KEY, count INTEGER NOT NULL);' },
]);

const pool = new HranaNamespacePool({
  baseUrl: 'http://127.0.0.1:8080',
  adminUrl: 'http://127.0.0.1:8081',
  namespaceMode: 'subdomain',
});

const projectRpc = await pool.ensureRpcFor('project-123');
await projectRpc.query('SELECT 1', []);
```

### Node.js `node:sqlite`

```ts
import {
  NodeSqliteDatabase,
  NodeSqliteDatabaseRpc,
  NodeSqliteProjectPool,
} from '@mosetta/sqlite-http/node';

const registryDb = new NodeSqliteDatabase('./registry.sqlite');
const projectPool = new NodeSqliteProjectPool({ directory: './projects-db' });
const rpc = projectPool.rpcFor('project-123');
```
