# @mosetta/sql

Experimental embedded libSQL server for trusted Node.js applications. Start one
server in a process, create databases and run typed statements without a user HTTP
listener. The server owns SQLite connections, replication and the transaction log.
There is no JavaScript fallback or second SQLite writer.

**Failure boundary.** A fatal log or native error can abort Node. Use a dedicated
process when the rest of the application must survive that failure. Never open
the same directory concurrently with a standalone sqld or a different SQLite
library. Test upgrades on a copy. Keep independent backups. This package does
not configure remote backups, authentication or automatic primary failover.

## Start here

The package contains the JS API, native sources and patches. Installation never
downloads or compiles executable code. [Build the addon](native/README.md) on the
target architecture or use a trusted build artifact. Set MOSETTA_SQL_BINARY to
its absolute path and MOSETTA_SQL_SHA256 to the expected digest from the builder,
or pass binary and sha256 to createServer. Keep the binary in a trusted directory.
The module verifies the digest before loading it. Restart Node to switch builds.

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

## Local replication

For experiments on a trusted machine, start a primary with `listen: true`.
Pass its returned server.port as primaryPort to a second Node process with
a separate directory. Create databases on the primary. Replica reads may lag.
Writes through a replica are forwarded to the primary. The optional gRPC
listener binds only to 127.0.0.1 on an ephemeral port. It has no authentication
or TLS. Leave it disabled on shared machines. No SQL or admin HTTP ports are opened.

## Verification

Run the tests from the source checkout. Without a configured binary only the
input checks run. With a binary the suite also tests sessions, recovery, directory
locking, replication and shutdown. Run `bash test/upgrade.sh` with Docker
to check two pinned baselines. One uses the standalone sqld from the single VPS
image (0.24.33), the other uses the previous upstream release (0.24.32).
For each baseline the test alternates writes on disposable copies, checking both
namespaces, 64-bit values and integrity after each handoff. This tests clean
storage transitions only. It does not certify all historical data or live upgrades.
