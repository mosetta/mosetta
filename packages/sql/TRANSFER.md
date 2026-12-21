# Planned primary handoff

Use this offline procedure to move the **single** writable primary to another machine. It
requires the current native addon on both machines, private local filesystems with working
directory locks and sync, and a trusted operator controlling both services. Keep independent
backups. Install `@mosetta/sql` locally on each machine so npm selects its native addon.
All three calls use the same [binary selection and overrides](README.md#custom-native-builds)
as `createServer`.

This is a planned outage. If the owner is unreachable or its disk state is unknown, stop.
A disconnected replica can lag. Never change its role, remove a marker, or start a second
writer from a backup. This protocol has no election, lease service or quorum.

## Move A to B

1. On B, reserve a **new** directory under a trusted, existing parent. Keep the reservation
   in place on the same filesystem through activation. Send the returned ID to A through
   the trusted operator channel.

   ```js
   import { prepareTransfer } from '@mosetta/sql/transfer';

   const id = await prepareTransfer({ path: '/srv/sql/primary-b' });
   ```

2. Quiesce clients, including writes forwarded by replicas. Disable automatic restarts.
   Await `server.close()` on A and confirm that the previous process exited successfully.
   Stop the replicas. If shutdown failed, recover on A and verify its data before starting
   a handoff. On A, export to a **new** path outside the data directory.

   ```js
   import { exportTransfer } from '@mosetta/sql/transfer';

   const digest = await exportTransfer({
     path: '/srv/sql/primary-a',
     output: '/srv/exports/a-to-b',
     id, // from B
   });
   ```

3. Transfer the entire export directory, including dotfiles and empty directories, to
   a separate input path on B. Protect the copy as sensitive data. Transfer the **returned**
   digest separately over an authenticated operator channel. Do not derive it from a
   received copy. Preserve the stopped original. Budget room for both the copy and the
   installed data on B.

   ```js
   import { activateTransfer } from '@mosetta/sql/transfer';

   await activateTransfer({
     path: '/srv/sql/primary-b',
     input: '/srv/imports/a-to-b',
     digest, // from A
   });
   ```

4. Only after activation, open B with `createServer` as primary. Keep application traffic
   paused. Check the expected databases, application high-water marks and
   `PRAGMA integrity_check` on each database. Configure the new primary's listener and TLS
   credentials. Repoint replicas using fresh replica directories, let them catch up and
   verify strong reads and forwarded writes before reopening traffic.

## Recovery and return

- The exporter holds the same nonblocking exclusive directory lock as the server while
  copying and verifying. It rejects a replica, a dirty shutdown sentinel, links and special
  files. An incomplete export cannot be activated. The native fence is persisted under
  lock. The exporter rechecks the source after fencing to detect an intervening writer.
- An export error can occur before **or** after the source has been fenced. Keep both
  services stopped. Resolve the cause and retry with the **same ID** and a fresh output
  directory. A fenced source rejects starts and different IDs. Its data stays intact.
- The receiver checks the one-use reservation, the ordered manifest of directories,
  file paths, sizes and SHA-256 digests, then verifies installed bytes before clearing
  its own fence under lock. A copied reservation on a different inode is rejected.
  Missing, extra or altered files fail validation. A partially installed destination
  can resume using the same verified export if existing files match. Keep the input
  and reservation until verification finishes. Never remove the fence by hand.
- If the activation process failed after clearing its fence, B may already own the data.
  Confirm the state on B before proceeding. Replaying a transfer cannot overwrite an
  activated directory. Each activation saves the spent ID with the store. A stale
  request using any of those IDs cannot retire a later owner.
- To **roll back**, repeat the procedure from B to a fresh directory
  on A using a new ID and a new export, even if clients have not resumed yet.
- Directory locks coordinate this addon only. An independent sqld, an older addon, an
  administrator copying a disk, or reverting an entire VM snapshot can bypass these
  safeguards. Exclude such writers operationally. Keep the reservation and data paths
  under exclusive control throughout the procedure. The digest verifies the handoff,
  not the logical correctness of the original database.
