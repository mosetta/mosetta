# Compact two-node VPS deployment

This profile upgrades an existing SQL-backed installation with four path-style S3 buckets in region `auto`. The two machines must be on a private, authenticated network. Both keep their original node IDs, operator configuration, shared secrets and databases. Use the same tested release on both machines.

| Primary | Compute node |
| --- | --- |
| Caddy, Node host with workerd, sqld, authenticated builder | Node host with workerd, sqld replica |
| Optional Pocket ID and ClickHouse | No Docker socket or object volume in the host |

Guest applications keep their existing database, object and telemetry capabilities. The primary Node host owns the filesystem object index and files. Only one process may mount that root for writes. The private DNS name `garage` remains an alias so that signed origins stay stable. Existing installations using a dedicated S3 service and NATS can continue to use the standard cluster overlay.

After this migration, [embedded SQL](embedded-sql.md) is a separate optional step for an
existing installation. Keep the two cutovers independent.

### Prerequisites

- Build the [runtime image](workerd/README.md) from this revision and use the matching builder. Do not mix a published earlier image with newer Compose files.
- Keep the regular installation's environment files. Prepare a second, private environment file on both nodes with two **different** secrets of at least 32 characters each, generated independently. Set `MOSETTA_CLUSTER_TOKEN` and `MOSETTA_BUILDER_TOKEN` to identical values on the two machines respectively. Never place either credential in an application or build job.
- Bind `CLUSTER_BIND_IP` and `WORKER_BIND_IP` only on private interfaces. Provide the primary address as `PRIMARY_HOST` on the compute node. Limit inbound ports to the enrolled peers. HTTP within the mesh relies on its encryption and peer authentication.
- Set `MOSETTA_STORAGE_PATH` on the primary to an empty dedicated directory owned by uid 1000, mode 0700, with sufficient free space for a complete second copy. Back up SQL, operator configuration and all four buckets independently. Preserve the old volumes.
- Use Docker Compose with support for `!override`, `!reset` and multiple environment files. Run the following examples from the deployment directory. Replace the image, source credentials file, volume and internal network with installation-specific values.

### Import and cutover

The import helper reads a private S3 HTTP endpoint with the original S3 credentials, region and four bucket names. Include the public reader credentials or the same platform internal secret in the protected source environment. The importer streams stored bytes without automatic decompression and retains content headers, timestamps and ETags. It verifies the local bytes by reading them back and comparing SHA-256 digests.

```sh
import_objects() {
  docker run --rm --init --read-only --user 1000:1000 --cap-drop ALL \
    --security-opt no-new-privileges --network "$SOURCE_NETWORK" \
    --env-file "$SOURCE_ENV" -e MOSETTA_STORAGE_ROOT=/data/storage \
    --mount "type=bind,src=$MOSETTA_STORAGE_PATH,dst=/data/storage" \
    --entrypoint node "$RUNTIME_IMAGE" /app/deploy/vps/single/import-objects.mjs "$1"
}
import_objects survey
import_objects warm
```

1. Check bucket counts and sizes. Repeat warm-up if the source changes during copying. Only the importer may access the staging root.
2. Block ingress, drain both hosts and stop external writers, jobs and direct uploads. Keep the old object service running for the final copy. Run `import_objects seal`. It rechecks warmed files, imports changed objects, removes stale **staging** entries, compares both inventories and writes a seal. A sealed volume rejects further imports.
3. Stop the old storage service, broker on the compute node, optional external collectors, NATS and namespace router. Retain the old configuration and volumes. Leave SQL and its replica in place. Start the new primary first, then the compute node. Keep public ingress closed during validation.
4. Compose file order on the primary is `docker-compose.yml`, `docker-compose.compact.yml`, then local image overrides. Pass `--profile builder`. On the compute node use `docker-compose.worker.yml` and `docker-compose.compact-worker.yml` with its pinned image. Use `--env-file .env --env-file .cluster-private` or `--env-file .env.worker --env-file .cluster-private`. Inspect the resolved service list with `config --services` before applying. Start named services with `up -d --no-deps --wait` to avoid starting ingress prematurely.
5. Check both private health endpoints for `directConnected`, verify the builder rejects an unauthenticated ping, compare platform indexes and check access to the four buckets from each node. Enable Caddy only after both hosts pass. Verify a signed upload, its ETag, visibility from the other node and cleanup. Remove the stopped old containers after acceptance. Keep independent backups.

Before opening ingress, a failed cutover can return to the original deployment with the original buckets. Stop both new hosts first. After accepting writes, roll back only to a compatible host on the **current** object root. The retired store is stale. Returning to it requires a separately verified reverse migration including deletions. The seal describes the initial import and is not a continuous backup. Take consistent volume snapshots including the SQLite index and WAL, or use the object backup service with a separate backup destination.

### Internal interfaces

- The primary serves signed object operations on port 3900 and public code and CDN reads on 3902. Publish them externally only through the existing Caddy routes. The gateway implements the Mosetta object contract, not every S3 extension.
- The private event channel on 9091 exchanges cache invalidations and accepted rate-limit hits. Admission remains local during a partition. Reconnect clears stale caches. This is best-effort coordination without durable delivery or a strict distributed counter.
- The broker on private port 9080 validates credentials before queueing work. Only this broker has the Docker socket. Each accepted build runs in a disposable sandbox. If the broker is unavailable, builds pause across both nodes.
- Tenant SQL uses the primary with an explicit namespace header. Registry reads can use the replica. No namespace HTTP router is required on compute nodes.
- Optional embedded telemetry loads a trusted, read-only module mounted at `/opt/mosetta/collector.mjs`. Set `MOSETTA_EMBEDDED_TELEMETRY=1`, `TELEMETRY_INGEST_URL=http://127.0.0.1:9100`, the shared ingest credential and ClickHouse settings. The controller owns subscriptions, timers and a bounded in-memory queue. A network-disabled worker normalizes batches. An accepted batch can still be lost on abrupt host termination before persistence. Do not expose port 9100.
