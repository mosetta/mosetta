# @mosetta/sql

Embedded SQL for trusted Node.js applications. Create databases, execute typed
statements and run scoped sessions with either libSQL or Node's built-in SQLite.
The experimental libSQL server also supports authenticated replication.

**Failure boundary.** A fatal log or native error can abort Node. Use a dedicated
process when the rest of the application must survive that failure. Never open
the same directory concurrently with a standalone sqld or a different SQLite
library. Test upgrades on a copy. Keep independent backups. This package does
not configure remote backups, per-user permissions or automatic primary failover.

## Start here

Use Node.js 22.18 or later. For a portable local server, choose `engine: 'sqlite'`
on any platform with `node:sqlite`, including Windows.

```sh
npm install @mosetta/sql
```

Choose one engine for each new, empty storage directory.

```js
import { createServer } from '@mosetta/sql';

const server = await createServer({ path: './data', engine: 'sqlite' });
try {
  const db = await server.createDatabase('shop');
  await db.execute('create table products(id integer primary key, title text)');
  await db.withSession(async session => {
    await session.execute('begin');
    await session.execute('insert into products values(?, ?)', [1n, 'Pen']);
    await session.execute('commit');
  });
  const result = await db.execute('select title from products where id = ?', [1n]);
  console.log(result.rows); // [['Pen']]
} finally {
  await server.close();
}
```

On later runs, open the same path and use `server.database('shop')`. That returns
a handle with no provisioning step. Missing databases fail on use. Names match
`[a-z0-9][a-z0-9_-]{0,127}`. Use one owner per directory. The native directory lock
coordinates instances of the libSQL addon only.

## Choosing an engine

| `engine` | Behavior |
| --- | --- |
| `'libsql'` (default) | Start the native server. Only one can run per process. |
| `'sqlite'` | Use local SQLite files without a native npm package. |
| `'auto'` | Select libSQL on supported platforms and SQLite elsewhere. |

`server.engine` reports the selected engine. Automatic selection happens before
loading code. An explicit native path or digest, including an environment override,
selects libSQL in auto mode. Missing packages, invalid options, checksum failures
and startup errors propagate to the caller. There is no retry with another engine.

The libSQL addon supports Linux x64 and arm64 with glibc 2.34+, and macOS 14+
arm64. For libSQL on Windows use Linux Node.js inside WSL2. npm installs the
matching optional package with `sqld.node` without install scripts. The wrapper
verifies the package name, exact version and SHA-256 digest before loading it.
If necessary, run `npm install --include=optional` on the target machine. Choose
a filesystem that permits loading native code and keep `@mosetta/sql` external
when bundling so Node can resolve its files.

SQLite accepts only `path` and `engine`. It runs synchronously on the calling
thread behind the same Promise API. It has no listeners, replication or offline
primary handoff. Its role is `primary`, port is zero and replication index is
null. SQLite operations can block the event loop. Overlapping writers can
receive a busy error. Use a single owner and a private storage directory.

Each engine checks the directory role. Opening a directory owned by the other
engine fails. Keep the hidden marker with your files. Pin the engine when moving
data between hosts and use a logical export and import for engine changes.

## Synchronous SQLite files

For existing SQLite files or an in-memory database, import the single-file API.
It preserves the file layout and uses JavaScript numbers for integer results.

```js
import { openSqlite } from '@mosetta/sql/sqlite';

const storage = openSqlite(':memory:');
try {
  storage.transaction(() => {
    storage.sql.exec('create table items (name text)');
    storage.sql.exec('insert into items values (?)', 'Pen');
  });
  console.log(storage.sql.exec('select name from items').one()); // { name: 'Pen' }
} finally {
  storage.close();
}
```

If the host already owns a `DatabaseSync` connection, use `bindSqlite(db)` from the same
entry point. It exposes `sql` and `transaction`, preserves the connection's pragmas and
leaves closing the database to the host. An existing transaction uses a savepoint.

Transactions use synchronous callbacks and nested savepoints. Scripts without
parameters return the last cursor. `splitSqlStatements` handles quotes, comments
and trigger bodies. `restoreSqliteDump(file, bytes)` accepts a UTF-8 dump for
a fresh file in a private staging directory. It requires the SQLite authorizer
in Node.js 24.10 or later. Discard the staging directory on any error.

## Custom native builds

For a bundled host or [a local build](native/README.md), pass `binary` (an
absolute path ending in `.node`) and `sha256` (the trusted hex digest from the
builder) to `createServer` or the [transfer functions](TRANSFER.md). Alternatively,
set `MOSETTA_SQL_BINARY` and `MOSETTA_SQL_SHA256` together. The options take
precedence over the environment, then the platform package is used if neither
override is set. Incomplete pairs and mismatched digests are errors. Keep the
binary in a trusted directory and restart Node to change builds.

## Queries and sessions

- execute accepts one SQL statement with positional values. Use null, string,
  finite number, signed 64-bit bigint, Buffer or Uint8Array. Unsafe integer numbers
  are rejected. SQLite integers come back as bigint and blobs as copied Buffers.
  The result contains columns, rows, affected, lastInsertId and replicationIndex.
  Use anonymous `?` placeholders. For embedded NUL bytes, use blobs. Some older
  Node.js releases truncate SQLite text at NUL and the SQLite server rejects
  such text parameters on those releases.
- Each standalone execute uses an independent connection. Use withSession to
  keep the connection for a sequence or transaction. Await each statement before
  starting another. The callback owns its session until it finishes. Closing it
  releases the connection and rolls back an unfinished transaction. No implicit
  commit or retry is performed. Never blindly retry a write after losing its reply.
- Up to eight sessions and 128 outstanding operations per server are accepted.
  Excess work is rejected. Native operations occupy libuv workers. An unbounded
  callback can delay close indefinitely. Do not call server.close inside it.
- close stops accepting new work, drains accepted calls, then shuts down native
  storage. Startup and the final native shutdown wait are synchronous. The
  shutdownTimeoutMs option defaults to 30000 and applies to the server shutdown
  phase. On failure, stop using this process as an owner. Reopen the data only
  after the process has exited. Use a fresh process for a different storage root.

## Replication between machines (libSQL)

Start one primary and one or more replicas with distinct local directories.
Use a private network and a dedicated cluster CA. Every peer with a valid client
certificate issued by this CA is a trusted SQL node. Keep the CA signing key off
the nodes. Each node needs its own PEM certificate and unencrypted PKCS#8 private
key. Use a server certificate with DNS SAN `sqld` and serverAuth on the primary,
and clientAuth certificates on replicas. Restrict key file access to the service
account. Restart the affected nodes to rotate credentials.

```js
// Each machine mounts its own credentials under /run/sql.
const tls = { ca: '/run/sql/ca.pem', cert: '/run/sql/cert.pem', key: '/run/sql/key.pem' };
const primary = await createServer({
  path: '/data/owner',
  replication: { role: 'primary', host: '10.0.0.1', port: 5001, tls },
});
await primary.createDatabase('shop');
```

```js
// In a separate process, on another machine.
const replica = await createServer({
  path: '/data/replica',
  replication: { role: 'replica', host: '10.0.0.1', port: 5001, tls },
});
const local = replica.database('shop');
const strong = replica.database('shop', { consistency: 'primary' });
```

The primary binds the configured address. A replica verifies the primary over
mutual TLS and requires a successful gRPC response at startup. Once connected,
it follows the replication log. A local read can lag or be proxied until the
replica catches up. Only already synchronized data can remain readable through
an outage. Strong queries always go to the primary. A disconnected primary
cannot be replaced by a local read. Writes on a replica are forwarded. A lost
reply can mean an unknown commit outcome. The primary RPC limit is eight seconds.
Discard interrupted sessions, check the operation's durable ID using a new
strong session and decide whether a retry is safe. There is no automatic replay.

`server.alive` checks the local server task only. To check a specific database,
run a local query and a primary query. The two results have different meanings
during a partition. Use `maxActiveNamespaces` to cap active namespaces.

The role is persisted on first use. Register a fresh directory for a new replica.
A replica cannot be started as a primary by changing a flag. Use the
[offline handoff protocol](TRANSFER.md) to move the writer with verified data.
There is no quorum or automatic promotion. An unavailable owner must be recovered
or independently fenced before any disaster recovery procedure.

For trusted container-local tools only, a primary can opt into standard Hrana and
admin HTTP using `compatibility: { httpPort: 18080, adminPort: 18081 }`. Both bind
to IPv4 loopback without authentication. Use an isolated network namespace.
Use the Host name localhost or explicitly pass x-namespace for requests.

## Local replication

For experiments on a trusted machine, start a primary with `listen: true`.
Pass its returned server.port as primaryPort to a second Node process with
a separate directory. Create databases on the primary. Replica reads may lag.
Writes through a replica are forwarded to the primary. The optional gRPC
listener binds only to 127.0.0.1 on an ephemeral port. It has no authentication
or TLS. Leave it disabled on shared machines. No SQL or admin HTTP ports are opened.

## Verification

Run the tests from the source checkout. SQLite contract tests run without an
addon. Set both environment variables above to run the same tests with libSQL,
plus native tests for recovery, directory
locking, replication and shutdown. Run `bash test/upgrade.sh` with Docker
to check two pinned baselines. One uses the standalone sqld from the single VPS
image (0.24.33), the other uses the previous upstream release (0.24.32).
For each baseline the test alternates writes on disposable copies, checking both
namespaces, 64-bit values and integrity after each handoff. This tests clean
storage transitions only. It does not certify all historical data or live upgrades.
