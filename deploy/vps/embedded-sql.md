# Embedded SQL on a compact VPS cluster

This optional profile is for an **existing, unsharded [compact installation](compact.md)**.
Each Node host owns an instance of [@mosetta/sql](../../packages/sql/README.md). The primary
serves one writer and workers keep separate local database replicas. The standalone
sqld and sqld-replica services are disabled. Workerd still runs in its own processes.
The original profiles remain available, including the single image with Bottomless.

A fatal storage error can terminate Node and its co-located services. Use a supervised
container, independent backups and a tested recovery plan. Do not select this profile
for an external database, sharded installation or a primary relying on Bottomless.
This profile preserves the compact backup service. It does not configure continuous
upload of the WAL.

## Build and rehearse

From the repository root, use a trusted Linux builder for the target architecture.
Prepare workerd following the [runtime instructions](workerd/README.md). Build
[the SQL addon](../../packages/sql/native/README.md) from this same commit or
download its verified artifact. The two build contexts contain architecture
directories such as arm64/ or amd64/. Keep them outside the repository.

```sh
docker buildx build --target sql-native --output "type=local,dest=$SQL_NATIVE" \
  -f packages/sql/native/Dockerfile packages/sql
docker buildx build --load --target embedded-runtime -f deploy/vps/single/Dockerfile \
  --build-context workerd-native="$WORKERD_NATIVE" --build-context sql-native="$SQL_NATIVE" \
  -t mosetta-embedded:trial .
node deploy/vps/test-embedded-compose.mjs
MOSETTA_SQL_TEST_IMAGE=mosetta-embedded:trial node deploy/vps/test-embedded-cluster.mjs
```

The test needs installed workspace dependencies, OpenSSL and Docker. It creates an
internal network, disposable credentials and fresh volumes. It exercises the real
image with workerd, the database adapters, a replica, a primary outage, an offline
transfer and the reverse transfer. Do not supply production credentials or data.

## Settings and cutover

Keep the existing authenticated private network, node IDs, object root, builder and
cluster tokens. Set the following in a protected Compose environment file per host.

| Setting | Primary | Worker |
| --- | --- | --- |
| MOSETTA_SQL_IMAGE | Verified embedded-runtime image | Matching build |
| MOSETTA_SQL_DATA | Absolute path to a **copy** of the closed database directory | Fresh empty directory per worker |
| MOSETTA_SQL_TLS | Directory with server identity | Directory with a distinct worker identity |
| SQLD_AUTH_TOKEN | Dedicated random bearer credential for maintenance | Unset |
| SQLD_ADMIN_AUTH_TOKEN | Independent random bearer credential for namespace management | Unset |
| CLUSTER_BIND_IP | Private address of the primary | Existing worker settings |
| PRIMARY_HOST | Unused | Private primary address |

Use at least 32 random bytes per token, encoded as hex. The two SQL credentials
must differ from each other and from both compact tokens. Give backup and trusted
seed tools the correct credentials. Do not include them in guest bindings.
Mount only ca.pem, cert.pem and key.pem in the TLS directory. Issue distinct
certificates from a dedicated cluster CA as specified in the package guide.
The primary certificate must cover DNS:sqld and serverAuth, and workers need
clientAuth. The private key is unencrypted PKCS#8, restricted to uid 1000.
Do not mount the CA signing key. All enrolled workers are trusted with SQL.

1. Back up the entire installation. Drain public traffic, writes and background
   tasks, including backup jobs. Disable automatic restart of the old services.
   Stop the old workers and primary cleanly. Confirm no processes own the volumes.
2. Copy the complete contents of the old primary's /var/lib/sqld/mosetta.sqld,
   including the metastore, journals and hidden files, into MOSETTA_SQL_DATA.
   The directory must directly contain dbs/default/data. Require a clean shutdown
   before copying. Use a dedicated local filesystem with working flock and fsync.
   Give uid 1000 exclusive write access. Never share this directory with another
   host or bind the old live volume. Preserve the original volume for rollback.
3. On the primary, resolve these files in order with the same project name as
   before. Use the existing compact environment files plus the new private SQL
   settings. On workers use the second sequence. Inspect the resolved service
   list and mounts before starting anything. Do not enable the offline-source
   profile. Remove the stopped old SQL containers from service discovery before
   reusing the sqld network alias. Preserve their volumes.

```sh
# From deploy/vps on the primary
docker compose --env-file .env --env-file .cluster-private --env-file .sql-private \
  -f docker-compose.yml -f docker-compose.compact.yml -f docker-compose.embedded.yml \
  --profile builder config --services

# From deploy/vps on a worker
docker compose --env-file .env.worker --env-file .cluster-private --env-file .sql-private \
  -f docker-compose.worker.yml -f docker-compose.compact-worker.yml \
  -f docker-compose.embedded-worker.yml config --services
```

4. With the verified arguments, replace `config --services` with
   `up -d --no-deps --wait edge-runtime`. Start the primary first. Confirm the
   registry, tenant databases and at least one known recent write. Start workers
   with empty data directories. Confirm both embeddedSql.local and
   embeddedSql.primary and the direct cluster link in /__mosetta_vps_health__.
   The local flag checks a query through the ordinary read path. It does not
   certify zero replication lag. Verify a read, write, snapshot and recovery
   with the actual installation. Reopen ingress only after acceptance.
5. On rejection before any new writes, stop the new services and restore the
   original Compose profile and original volumes. After accepting writes,
   preserve the **current** primary. Stop all writers, verify a fresh offline copy
   on a matching standalone sqld before switching back, and rebuild replicas.
   Never restart an old, stale writer or let an old binary bypass a transfer fence.

## Routing and failure policy

- Port 5001 carries native gRPC replication and primary operations. Port 5002
  carries the peer HTTPS gateway for tenant SQL, provisioning and snapshots.
  Both require mutual TLS. Allow only cluster peers through the private firewall.
  Reconnects do not replay SQL after an ambiguous commit.
- Ordinary registry reads may run locally. Auth, revocations and registry mutations
  use primary consistency. On the primary, tenant queries use native connections.
  On workers, tenant operations stay on the primary through the protected gateway.
  During an outage, previously synchronized reads can remain available. Health
  reports a degraded state and strict operations fail.
- The trusted Docker network retains the sqld alias for tools. Ports 8080 and
  8081 require separate bearer tokens and must never be published. Only the
  supported pipeline, dump and namespace lifecycle paths are forwarded. The
  application host uses private loopback endpoints 18080 and 18081 for compatible
  operations. Do not share the container network namespace with untrusted code.
- For a planned primary move use the [handoff procedure](../../packages/sql/TRANSFER.md).
  Run the commands offline as uid 1000 with access to the parent directory of the
  storage root. In this image the addon lives at /opt/mosetta/sqld.node. Supply
  the digest from the trusted build. Never point MOSETTA_SQL_DATA at the export.
  Point it at the **activated destination**. Move the other primary responsibilities
  (object root, cluster address and broker) separately, then reconnect fresh workers.
  A network partition alone never elects a new writer. If the primary is lost,
  use the installation's disaster recovery procedure.
