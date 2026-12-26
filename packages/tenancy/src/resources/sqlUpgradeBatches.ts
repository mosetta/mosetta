import { AppError } from '@mosetta/core';
import type { ISqlDatabase } from '../sql';

/** Raised when attempting to record an upgrade batch whose `batchId` already exists for the project. */
export class UpgradeBatchConflictError extends AppError {
  constructor(batchId: string) {
    super({
      appErrorType: 'UPGRADE_BATCH_CONFLICT',
      message: `Upgrade batch already exists: ${batchId}`,
      status: 409,
      exposure: 'public',
      publicMessage: 'Upgrade batch already exists',
    });
  }
}

/** Mode in which an upgrade batch wrote updated entities. */
export type TUpgradeBatchMode = 'draft' | 'publish';

/** Stored snapshot of one entity touched by a mass upgrade batch. */
export interface IUpgradeBatchEntryRecord {
  readonly kind: 'pages' | 'prefabs';
  readonly name: string;
  readonly prevLiveRev: number | null;
  readonly newLiveRev: number | null;
  readonly draftId: string | null;
  readonly status: 'applied' | 'skipped' | 'failed';
  readonly light: 'green' | 'yellow' | 'red';
  readonly nodeCount: number;
  readonly error?: string;
}

/** Stored summary counters for an upgrade batch. */
export interface IUpgradeBatchSummary {
  readonly applied: number;
  readonly skipped: number;
  readonly failed: number;
}

/** Persisted mass upgrade batch record for history and batch rollback. */
export interface IUpgradeBatchRecord {
  readonly batchId: string;
  readonly palette: string;
  readonly toVersion: string;
  readonly mode: TUpgradeBatchMode;
  readonly createdBy: string | null;
  readonly createdAtMs: number;
  readonly rolledBackAtMs: number | null;
  readonly summary: IUpgradeBatchSummary;
  readonly entries: readonly IUpgradeBatchEntryRecord[];
}

interface IUpgradeBatchRow {
  readonly batch_id: string;
  readonly palette: string;
  readonly to_version: string;
  readonly mode: TUpgradeBatchMode;
  readonly created_by: string | null;
  readonly created_at_ms: number;
  readonly rolled_back_at_ms: number | null;
  readonly summary_json: string;
  readonly entries_json: string;
}

function parseJsonOr<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    // fallback: corrupted legacy JSON payload degrades to empty summary/entries
    return fallback;
  }
}

function toRecord(row: IUpgradeBatchRow): IUpgradeBatchRecord {
  return {
    batchId: row.batch_id,
    palette: row.palette,
    toVersion: row.to_version,
    mode: row.mode,
    createdBy: row.created_by,
    createdAtMs: Number(row.created_at_ms),
    rolledBackAtMs: row.rolled_back_at_ms === null ? null : Number(row.rolled_back_at_ms),
    summary: parseJsonOr<IUpgradeBatchSummary>(row.summary_json, { applied: 0, skipped: 0, failed: 0 }),
    entries: parseJsonOr<IUpgradeBatchEntryRecord[]>(row.entries_json, []),
  };
}

/**
 * O(1) SQL store for project mass-upgrade batches (`project_upgrade_batches`).
 * Supports recording a batch, listing recent batches, loading one batch, and marking rollback.
 */
export class SqlUpgradeBatchStore {
  constructor(private readonly database: ISqlDatabase) {}

  async record(projectId: string, batch: IUpgradeBatchRecord): Promise<void> {
    const res = await this.database.prepare(
      `INSERT OR IGNORE INTO project_upgrade_batches (
         project_id, batch_id, palette, to_version, mode, created_by, created_at_ms, rolled_back_at_ms, summary_json, entries_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      projectId,
      batch.batchId,
      batch.palette,
      batch.toVersion,
      batch.mode,
      batch.createdBy,
      batch.createdAtMs,
      batch.rolledBackAtMs,
      JSON.stringify(batch.summary),
      JSON.stringify(batch.entries),
    ).run();
    if (Number(res.meta?.changes ?? 0) === 0) {
      throw new UpgradeBatchConflictError(batch.batchId);
    }
  }

  async list(
    projectId: string,
    options: { readonly palette?: string; readonly limit?: number } = {},
  ): Promise<readonly IUpgradeBatchRecord[]> {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)));
    const rows = options.palette
      ? await this.database.prepare(
        `SELECT batch_id, palette, to_version, mode, created_by, created_at_ms, rolled_back_at_ms, summary_json, entries_json
           FROM project_upgrade_batches
          WHERE project_id = ? AND palette = ?
          ORDER BY created_at_ms DESC
          LIMIT ?`,
      ).bind(projectId, options.palette, limit).all<IUpgradeBatchRow>()
      : await this.database.prepare(
        `SELECT batch_id, palette, to_version, mode, created_by, created_at_ms, rolled_back_at_ms, summary_json, entries_json
           FROM project_upgrade_batches
          WHERE project_id = ?
          ORDER BY created_at_ms DESC
          LIMIT ?`,
      ).bind(projectId, limit).all<IUpgradeBatchRow>();
    return (rows.results ?? []).map(toRecord);
  }

  async get(projectId: string, batchId: string): Promise<IUpgradeBatchRecord | null> {
    const row = await this.database.prepare(
      `SELECT batch_id, palette, to_version, mode, created_by, created_at_ms, rolled_back_at_ms, summary_json, entries_json
         FROM project_upgrade_batches
        WHERE project_id = ? AND batch_id = ?`,
    ).bind(projectId, batchId).first<IUpgradeBatchRow>();
    return row ? toRecord(row) : null;
  }

  async markRolledBack(projectId: string, batchId: string, atMs: number): Promise<boolean> {
    const res = await this.database.prepare(
      `UPDATE project_upgrade_batches
          SET rolled_back_at_ms = ?
        WHERE project_id = ? AND batch_id = ? AND rolled_back_at_ms IS NULL`,
    ).bind(atMs, projectId, batchId).run();
    return Number(res.meta?.changes ?? 0) > 0;
  }
}
