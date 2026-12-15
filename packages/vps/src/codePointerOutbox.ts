import { Errors } from '@mosetta/core';
import type { ISqlDatabase } from '@mosetta/sqlite-http';
import { SqlMutableObjects } from '@mosetta/sqlite-http/mutableObjects';
import { VpsStorageError } from './errors';
import { isCodePointer } from './mutableObjectKeys.mjs';

interface ITarget {
  readonly bucket: string;
  readonly key: string;
}

interface IProjection extends ITarget {
  readonly body: Uint8Array | null;
  readonly contentType: string;
  readonly cacheControl: string;
  readonly signal: AbortSignal;
}

interface IOutboxOptions {
  readonly db: ISqlDatabase;
  readonly buckets: readonly [string, string];
  /** Unconditional PUT (or DELETE for a tombstone). Reject on non-success. */
  readonly write: (projection: IProjection) => Promise<void>;
  readonly onError: (error: Error) => void;
}

// Use the SQL primary's clock across restarts and across stateless supervisors.
const NOW_MS = 'CAST((julianday(\'now\') - 2440587.5) * 86400000 AS INTEGER)';
const READY = `synced_revision < revision AND next_attempt_ms <= ${NOW_MS}`;
const PARALLEL_KEYS = 8;
const REQUEST_MS = 30_000;

// Match the project-relative pointer, never a package file also named index.json.
// This is used both in triggers (NEW.object_key) and the one-time backfill.
function pointerPredicate(key: string): string {
  const slash = `instr(substr(${key}, 10), '/')`;
  return `${key} GLOB 'projects/[a-z0-9]*/*'
    AND substr(${key}, 10, ${slash} - 1) NOT GLOB '*[^a-z0-9-]*'
    AND substr(${key}, 10 + ${slash}) IN ('index.json','deps/index.json','drafts/pool.json')`;
}

function trigger(event: 'INSERT' | 'UPDATE'): string {
  return `CREATE TRIGGER IF NOT EXISTS vps_code_enqueue_${event} AFTER ${event} ON vps_mutable_objects
    WHEN ${pointerPredicate('NEW.object_key')}
    BEGIN
      INSERT INTO vps_code_outbox(bucket, object_key) VALUES (NEW.bucket, NEW.object_key)
      ON CONFLICT(bucket, object_key) DO UPDATE SET revision = revision + 1;
    END`;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS vps_code_outbox (
    bucket TEXT NOT NULL, object_key TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1, synced_revision INTEGER NOT NULL DEFAULT 0,
    next_attempt_ms INTEGER NOT NULL DEFAULT 0, lease_id TEXT,
    PRIMARY KEY (bucket, object_key)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS vps_code_pending ON vps_code_outbox(next_attempt_ms)
    WHERE synced_revision < revision`,
  trigger('INSERT'),
  trigger('UPDATE'),
  `INSERT INTO vps_code_outbox(bucket, object_key)
    SELECT bucket, object_key FROM vps_mutable_objects WHERE ${pointerPredicate('object_key')}
    ON CONFLICT(bucket, object_key) DO NOTHING`,
];

/**
 * SQL CAS and enqueue share one commit, including seed, import and tombstone writes.
 * A row survives delivery to retain its rate limit. Only the current owner can ack
 * the exact revision it read, so later commits remain pending even during a slow PUT.
 */
export class CodePointerOutbox {
  private timer?: ReturnType<typeof setInterval>;

  private running?: Promise<void>;

  constructor(private readonly options: IOutboxOptions) {}

  async ready(): Promise<void> {
    const { db } = this.options;
    await new SqlMutableObjects(db).ready();
    await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
  }

  start(): void {
    this.timer ??= setInterval(() => {
      if (!this.running) void this.flush().catch((error) => this.options.onError(Errors.toError(error)));
    }, 250);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  flush(): Promise<void> {
    this.running ??= this.drain().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async drain(): Promise<void> {
    const { db, buckets } = this.options;
    // Bound a single sweep even if publishers continuously introduce new keys.
    for (let page = 0; page < 8; page++) {
      const { results } = await db.prepare(
        `SELECT bucket, object_key AS key FROM vps_code_outbox
         WHERE ${READY} AND bucket IN (?, ?) ORDER BY next_attempt_ms LIMIT ?`,
      ).bind(...buckets, PARALLEL_KEYS).all<ITarget>();
      const outcomes = await Promise.allSettled(results.map((target) => this.project(target)));
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') this.options.onError(Errors.toError(outcome.reason));
      }
      if (results.length < PARALLEL_KEYS) return;
    }
  }

  private async project({ bucket, key }: ITarget): Promise<void> {
    if (!isCodePointer(key)) throw new VpsStorageError('Unexpected code pointer key');
    const { db, write } = this.options;
    const id = crypto.randomUUID();
    // An abandoned claim expires after the request deadline and one full R2 cooldown.
    const signal = AbortSignal.timeout(REQUEST_MS);
    const claim = await db.prepare(
      `UPDATE vps_code_outbox SET lease_id = ?, next_attempt_ms = ${NOW_MS} + ?
       WHERE bucket = ? AND object_key = ? AND ${READY}`,
    ).bind(id, REQUEST_MS + 5_000, bucket, key).run();
    if (!claim.meta.changes) return;

    const row = await db.prepare(
      `SELECT q.revision, o.body, o.content_type AS contentType
       FROM vps_code_outbox q JOIN vps_mutable_objects o USING(bucket, object_key)
       WHERE q.bucket = ? AND q.object_key = ? AND q.lease_id = ?`,
    ).bind(bucket, key, id).first<{ revision: number; body: Uint8Array | null; contentType: string | null }>();
    if (!row) return;

    let acknowledged = 0;
    try {
      signal.throwIfAborted();
      await write({
        bucket, key, body: row.body, signal,
        contentType: row.contentType || 'application/json; charset=utf-8',
        cacheControl: 'no-cache',
      });
      acknowledged = row.revision;
    } catch (error) {
      // A failed request may already have reached the bucket. Retry the latest snapshot after cooldown.
      throw new VpsStorageError('Code pointer projection failed', { parentError: Errors.toError(error), retryable: true });
    } finally {
      // Measure from completion, even on failure. Allow one millisecond for rounding the SQL clock.
      await db.prepare(
        `UPDATE vps_code_outbox SET synced_revision = max(synced_revision, ?),
           lease_id = NULL, next_attempt_ms = ${NOW_MS} + 1001
         WHERE bucket = ? AND object_key = ? AND lease_id = ?`,
      ).bind(acknowledged, bucket, key, id).run();
    }
  }
}
