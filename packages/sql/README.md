# @mosetta/sql

Experimental embedded libSQL server for trusted Node.js applications. Start one
server in a process, create databases and run typed statements without a user HTTP
listener. The server owns SQLite connections, replication and the transaction log.
There is no JavaScript fallback or second SQLite writer.

**Failure boundary.** A fatal log or native error can abort Node. Use a dedicated
process when the rest of the application must survive that failure. Never open
the same directory concurrently with a standalone sqld or a different SQLite
library. Test upgrades on a copy. Keep independent backups. This package does
not configure remote backups, per-user permissions or automatic primary failover.

## Start here

Use Node.js 22.18 or later on Linux x64 or arm64 with glibc 2.34+, or macOS 14+ arm64.
On Windows, install Linux Node.js inside WSL2 and run both npm and the app there.
Native Windows and Alpine Linux (musl) have no prebuilt addon.

```sh
npm install @mosetta/sql
```

npm installs the matching optional package with a prebuilt `sqld.node`.
No install scripts or compiler are required. The wrapper checks the package
name, exact version and SHA-256 digest before loading the addon. If optional
dependencies were omitted, rerun `npm install --include=optional` on the target
machine. Install on a filesystem that allows loading native code. When bundling, keep `@mosetta/sql` external so Node can resolve its files.

For a new, empty storage directory:

```js
import { createServer } from '@mosetta/sql';

const server = await createServer({ path: './data' });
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
coordinates instances of this addon only.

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

## Replication between machines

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

Run the tests from the source checkout. Set both environment variables above
to enable native tests for sessions, recovery, directory
locking, replication and shutdown. Run `bash test/upgrade.sh` with Docker
to check two pinned baselines. One uses the standalone sqld from the single VPS
image (0.24.33), the other uses the previous upstream release (0.24.32).
For each baseline the test alternates writes on disposable copies, checking both
namespaces, 64-bit values and integrity after each handoff. This tests clean
storage transitions only. It does not certify all historical data or live upgrades.
