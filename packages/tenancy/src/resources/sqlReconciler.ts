import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import { RESOURCE_SQL_NOW } from './reserveSql';

export const DEFAULT_ABANDONED_CREATION_MS = 5 * 60_000;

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
}
