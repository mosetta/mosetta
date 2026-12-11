import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/tenancy';
import type { ISqlDatabase, ISqlStatement } from '../../tenancy/src/tenancy';
import { maintainProjectMedia } from '../../media/src/media';
import type { IMediaStorageBinding } from '../../media/src/media';

function openMemorySqlDb(): { db: ISqlDatabase; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  for (const m of REGISTRY_MIGRATIONS) {
    raw.exec(m.sql);
  }
  const makeStmt = (sql: string, params: readonly unknown[] = []): ISqlStatement => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    first<T>() {
      const row = raw.prepare(sql).get(...(params as SQLInputValue[]));
      return Promise.resolve((row ?? null) as T | null);
    },
    all<T>() {
      const rows = raw.prepare(sql).all(...(params as SQLInputValue[]));
      return Promise.resolve({ results: rows as T[] });
    },
    run() {
      const info = raw.prepare(sql).run(...(params as SQLInputValue[]));
      return Promise.resolve({ meta: { changes: Number(info.changes ?? 0) } });
    },
  });
  return {
    raw,
    db: {
      prepare: (sql) => makeStmt(sql),
      async batch(statements) {
        const results: { meta: { changes?: number } }[] = [];
        for (const stmt of statements) results.push(await stmt.run());
        return results;
      },
    },
  };
}

function makeStubStorage(projectId: string, discardExpired = vi.fn(() => Promise.resolve(undefined))): IMediaStorageBinding {
  return {
    projectId,
    bindingId: 'bind-1',
    physicalFingerprint: 'f'.repeat(64),
    sourceKey: 'primary',
    sourceGeneration: 1,
    issue: vi.fn(),
    inspectStage: vi.fn(),
    discardExpired,
    save: vi.fn(),
    inspectSaved: vi.fn(),
    publish: vi.fn(),
    read: vi.fn(),
    publicUrl: (key) => `https://cdn.example.invalid/${key}`,
  };
}

function seedProjectWithBinding(raw: DatabaseSync, projectId: string, now: number): void {
  const fp = 'f'.repeat(64);
  raw.prepare(
    `INSERT INTO projects (id, subdomain, status, mode, storage_prefix, created_at, namespace, ready)
     VALUES (?, ?, 'active', 'shared', ?, ?, ?, 1)`,
  ).run(projectId, projectId, `projects/${projectId}/`, new Date(now - 10_000).toISOString(), projectId);
  raw.prepare(
    `INSERT INTO project_scopes (project_id, id, title, title_key, description, created_at)
     VALUES (?, 'common', 'Common', 'common', '', ?)`,
  ).run(projectId, new Date(now - 10_000).toISOString());
  raw.prepare(
    `INSERT INTO project_media_storage_bindings (project_id, binding_id, profile_id, physical_fingerprint, endpoint, private_bucket, private_prefix, public_bucket, public_prefix, public_base, created_at_ms)
     VALUES (?, ?, 'managed', ?, 'https://s3.invalid/', 'priv', 'p/', 'pub', 'p/', 'https://cdn.invalid/', ?)`,
  ).run(projectId, `bind-${projectId}`, fp, now - 10_000);
}

function insertTicket(raw: DatabaseSync, input: {
  projectId: string;
  digest: string;
  resourceId: string;
  incarnation: string;
  sha256: string;
  expiresAtMs: number;
}): void {
  raw.prepare(
    `INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state)
     VALUES (?, ?, 'media', ?, ?, 'common', 1, 'live')`,
  ).run(input.projectId, input.resourceId, `media/${input.resourceId}`, input.incarnation);
  raw.prepare(
    `INSERT INTO media_upload_tickets (
      ticket_digest, project_id, resource_id, incarnation, scope_id, access_version,
      owner_person_id, owner_proof_digest, continuation_json, source_key, source_generation,
      command_digest, expected_sha256, size, content_type, staging_key, final_key,
      issue_operation_id, publish_operation_id, expires_at_ms
    ) VALUES (?, ?, ?, ?, 'common', 1, 'person-1', ?, '{}', 'primary', 1, ?, ?, 128, 'image/png', ?, ?, ?, ?, ?)`,
  ).run(
    input.digest,
    input.projectId,
    input.resourceId,
    input.incarnation,
    'c'.repeat(64),
    'd'.repeat(64),
    input.sha256,
    `staging/${input.projectId}/${input.resourceId}/${input.incarnation}`,
    `final/${input.resourceId}.png`,
    `issue-${input.digest}`,
    `pub-${input.digest}`,
    input.expiresAtMs,
  );
}

describe('maintainProjectMedia', () => {
  it('purges expired preview leases and upload tickets while keeping active rows', async () => {
    const { db, raw } = openMemorySqlDb();
    const projectId = 'proj-maint-1';
    const now = 1_750_000_000_000;
    const sha = 'a'.repeat(64);
    seedProjectWithBinding(raw, projectId, now);
    raw.prepare(
      `INSERT INTO media_preview_leases (id, project_id, operation_id, preview_token, assets_json, expires_at_ms)
       VALUES ('lease-expired', ?, NULL, 'tok-1', '[]', ?),
              ('lease-active', ?, NULL, 'tok-2', '[]', ?)`,
    ).run(projectId, now - 1_000, projectId, now + 60_000);
    insertTicket(raw, { projectId, digest: 'digest-expired', resourceId: 'res-1', incarnation: 'inc-1', sha256: sha, expiresAtMs: now - 1_000 });
    insertTicket(raw, { projectId, digest: 'digest-active', resourceId: 'res-2', incarnation: 'inc-2', sha256: sha, expiresAtMs: now + 60_000 });

    const discardExpired = vi.fn(() => Promise.resolve(undefined));
    await maintainProjectMedia(db, makeStubStorage(projectId, discardExpired), { now, allowPublication: false });

    expect(discardExpired).toHaveBeenCalledTimes(1);
    const remainingLeases = raw.prepare('SELECT id FROM media_preview_leases ORDER BY id').all() as { id: string }[];
    expect(remainingLeases.map((r) => r.id)).toEqual(['lease-active']);
    const remainingTickets = raw.prepare('SELECT ticket_digest FROM media_upload_tickets ORDER BY ticket_digest').all() as { ticket_digest: string }[];
    expect(remainingTickets.map((r) => r.ticket_digest)).toEqual(['digest-active']);
  });

  it('records a retry backoff row when discarding an expired upload fails', async () => {
    const { db, raw } = openMemorySqlDb();
    const projectId = 'proj-maint-2';
    const now = 1_750_000_000_000;
    const sha = 'b'.repeat(64);
    seedProjectWithBinding(raw, projectId, now);
    insertTicket(raw, { projectId, digest: 'digest-fail', resourceId: 'res-1', incarnation: 'inc-1', sha256: sha, expiresAtMs: now - 1_000 });

    const discardExpired = vi.fn(() => Promise.reject(new Error('transient S3 outage')));
    await maintainProjectMedia(db, makeStubStorage(projectId, discardExpired), { now, allowPublication: false });

    const retries = raw.prepare('SELECT work_id, retry_at_ms FROM media_maintenance_retries WHERE project_id = ?')
      .all(projectId) as { work_id: string; retry_at_ms: number }[];
    expect(retries).toEqual([{ work_id: 'digest-fail', retry_at_ms: now + 300_000 }]);
    const remainingTickets = raw.prepare('SELECT ticket_digest FROM media_upload_tickets WHERE project_id = ?').all(projectId);
    expect(remainingTickets).toHaveLength(1);
  });
});
