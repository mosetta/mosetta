import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import { RESOURCE_SQL_NOW } from './reserveSql';

export const DEFAULT_ABANDONED_CREATION_MS = 5 * 60_000;
export const DEFAULT_PRE_CATALOGUE_UNCERTAIN_STALE_MS = 15 * 60_000;

/**
 * SQL predicate for pre-catalogue operations safe to settle: either the credential lease elapsed
 * (`uncertain`/`active`), or an `uncertain` operation (which can never claim another step) has
 * been idle since its last step/creation beyond `staleMs` (covers long-lived CI program tokens).
 */
export function preCatalogueSettlePredicate(alias: string, nowExpr: string, staleMs = DEFAULT_PRE_CATALOGUE_UNCERTAIN_STALE_MS): string {
  const prefix = alias ? `${alias}.` : '';
  const lastActivity = `COALESCE((SELECT MAX(s.started_at_ms) FROM project_io_steps s WHERE s.operation_id = ${prefix}operation_id), ${prefix}created_at_ms)`;
  return `((${prefix}state IN ('uncertain', 'active') AND ${prefix}credential_end_ms <= ${nowExpr})`
    + ` OR (${prefix}state = 'uncertain' AND (${nowExpr} - ${lastActivity}) >= ${Math.trunc(staleMs)}))`;
}

/**
 * Primary SQL primitive for retiring abandoned `ready = 0` project creations so an
 * interrupted `createSite` never permanently locks a person's project quota.
 */
export class SqlResourceReconciler {
  constructor(private readonly db: ISqlDatabase) {}

  async abandonStaleCreations(options: {
    readonly personId?: string;
    readonly projectId?: string;
    readonly olderThanMs?: number;
    readonly nowMs?: number;
  } = {}): Promise<number> {
    const olderThanMs = options.olderThanMs ?? DEFAULT_ABANDONED_CREATION_MS;
    const useClock = options.nowMs === undefined;
    const nowExpr = useClock ? RESOURCE_SQL_NOW : '?';
    const where: string[] = [
      'c.state IN (\'running\', \'uncertain\')',
      'p.ready = 0',
      'p.status = \'active\'',
      `(${nowExpr} - c.created_at_ms) >= ?`,
    ];
    const bindings: unknown[] = useClock ? [olderThanMs] : [options.nowMs, olderThanMs];
    if (options.personId !== undefined) {
      where.push('c.person_id = ?');
      bindings.push(options.personId);
    }
    if (options.projectId !== undefined) {
      where.push('c.project_id = ?');
      bindings.push(options.projectId);
    }
    try {
      const found = await this.db.prepare(
        `SELECT c.id, c.project_id FROM project_creations c JOIN projects p ON p.id = c.project_id WHERE ${where.join(' AND ')} LIMIT 50`,
      ).bind(...bindings).all<{ id: string; project_id: string }>();
      if (!found.results.length) return 0;
      const stmts = found.results.flatMap((row) => [
        this.db.prepare('UPDATE project_creations SET state = \'uncertain\' WHERE id = ? AND state = \'running\'').bind(row.id),
        this.db.prepare('UPDATE projects SET status = \'deleted\' WHERE id = ? AND ready = 0 AND status = \'active\'').bind(row.project_id),
      ]);
      const results = await this.db.batch(stmts);
      let abandoned = 0;
      for (let i = 1; i < results.length; i += 2) {
        if ((results[i].meta.changes ?? 0) > 0) abandoned++;
      }
      return abandoned;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** Settles expired `uncertain` service handshake attempts and service I/O operations after their proofs have died. */
  async reconcileExpiredServiceAttempts(options: {
    readonly projectId?: string;
    readonly nowMs?: number;
  } = {}): Promise<{ readonly technicalAttempts: number; readonly serviceOperations: number }> {
    const useClock = options.nowMs === undefined;
    const nowExpr = useClock ? RESOURCE_SQL_NOW : '?';
    const techWhere = ['state = \'uncertain\'', `expires_at_ms <= ${nowExpr}`];
    const techBindings: unknown[] = useClock ? [] : [options.nowMs];
    if (options.projectId !== undefined) {
      techWhere.push('(consumer_project_id = ? OR publisher_project_id = ?)');
      techBindings.push(options.projectId, options.projectId);
    }
    const opWhere = ['target_name = \'services\'', 'state = \'uncertain\'', `credential_end_ms <= ${nowExpr}`];
    const opBindings: unknown[] = useClock ? [] : [options.nowMs];
    if (options.projectId !== undefined) {
      opWhere.push('project_id = ?');
      opBindings.push(options.projectId);
    }
    try {
      const [techResult, opRows] = await Promise.all([
        this.db.prepare(
          `UPDATE service_technical_attempts SET publisher_state = CASE WHEN publisher_state = 'uncertain' THEN 'completed' ELSE publisher_state END, state = 'completed' WHERE ${techWhere.join(' AND ')}`,
        ).bind(...techBindings).run(),
        this.db.prepare(`SELECT operation_id FROM project_io_operations WHERE ${opWhere.join(' AND ')} LIMIT 50`)
          .bind(...opBindings).all<{ operation_id: string }>(),
      ]);
      const technicalAttempts = techResult.meta.changes ?? 0;
      if (!opRows.results.length) return { technicalAttempts, serviceOperations: 0 };
      const stmts = opRows.results.flatMap(({ operation_id: id }) => [
        this.db.prepare('UPDATE project_io_steps SET state = \'confirmed\' WHERE operation_id = ? AND state = \'uncertain\'').bind(id),
        this.db.prepare('UPDATE project_io_operations SET state = \'completed\' WHERE operation_id = ? AND state = \'uncertain\'').bind(id),
      ]);
      const results = await this.db.batch(stmts);
      let serviceOperations = 0;
      for (let i = 1; i < results.length; i += 2) {
        if ((results[i].meta.changes ?? 0) > 0) serviceOperations++;
      }
      return { technicalAttempts, serviceOperations };
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /**
   * Settles expired or stale-uncertain pre-catalogue `project_io_operations`
   * that never entered `project_io_catalogues`.
   */
  async reconcileExpiredPreCatalogueOperations(options: {
    readonly projectId?: string;
    readonly operationId?: string;
    readonly nowMs?: number;
    readonly uncertainStaleMs?: number;
  } = {}): Promise<number> {
    const useClock = options.nowMs === undefined;
    const nowExpr = useClock ? RESOURCE_SQL_NOW : '?';
    const staleMs = options.uncertainStaleMs ?? DEFAULT_PRE_CATALOGUE_UNCERTAIN_STALE_MS;
    const predicateO = preCatalogueSettlePredicate('o', nowExpr, staleMs);
    const predicateDirect = preCatalogueSettlePredicate('project_io_operations', nowExpr, staleMs);
    const where = [
      'o.target_name <> \'services\'',
      predicateO,
      'NOT EXISTS (SELECT 1 FROM project_io_catalogues c WHERE c.operation_id = o.operation_id)',
    ];
    const bindings: unknown[] = useClock ? [] : [options.nowMs, options.nowMs];
    if (options.projectId !== undefined) {
      where.push('o.project_id = ?');
      bindings.push(options.projectId);
    }
    if (options.operationId !== undefined) {
      where.push('o.operation_id = ?');
      bindings.push(options.operationId);
    }
    try {
      const rows = await this.db.prepare(
        `SELECT o.operation_id FROM project_io_operations o WHERE ${where.join(' AND ')} LIMIT 50`,
      ).bind(...bindings).all<{ operation_id: string }>();
      if (!rows.results.length) return 0;
      const nowBindings = useClock ? [] : [options.nowMs, options.nowMs];
      const stmts = rows.results.flatMap(({ operation_id: id }) => [
        this.db.prepare(
          `UPDATE project_io_steps SET state = 'confirmed' WHERE operation_id = ? AND state IN ('claimed', 'uncertain')
           AND EXISTS (SELECT 1 FROM project_io_operations o WHERE o.operation_id = project_io_steps.operation_id
             AND o.target_name <> 'services' AND ${predicateO}
             AND NOT EXISTS (SELECT 1 FROM project_io_catalogues c WHERE c.operation_id = o.operation_id))`,
        ).bind(id, ...nowBindings),
        this.db.prepare(
          `UPDATE project_io_operations SET state = 'completed' WHERE operation_id = ? AND target_name <> 'services'
           AND ${predicateDirect}
           AND NOT EXISTS (SELECT 1 FROM project_io_catalogues c WHERE c.operation_id = project_io_operations.operation_id)`,
        ).bind(id, ...nowBindings),
      ]);
      const results = await this.db.batch(stmts);
      let settled = 0;
      for (let i = 1; i < results.length; i += 2) {
        if ((results[i].meta.changes ?? 0) > 0) settled++;
      }
      return settled;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
