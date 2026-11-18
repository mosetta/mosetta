import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import type { TReadProjectIo } from './model';
import { projectIoGuard } from './guardSql';

/** The active project, full original pass/family/current and actual INSERTs share one transaction. */
export async function ensureProjectPalette(db: ISqlDatabase, read: TReadProjectIo, projectId: string, brand: string,
  credentialKey: string, now: () => number = Date.now): Promise<{ readonly previous: number; readonly next: number }> {
  if (!/^[a-f0-9]{64}$/.test(credentialKey) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(brand)) throw new IdentityError('INVALID_REQUEST');
  const check = await read(); ProjectCataloguePolicy.witness(check.catalogue);
  const guard = projectIoGuard(check, projectId), id = crypto.randomUUID();
  const deadline = Math.min(check.proof.expiresAt * 1000, check.sourceDeadlineMs, check.cacheable ? check.decisionDeadlineMs : Number.MAX_SAFE_INTEGER);
  try {
    const result = await db.prepare(`${guard.cte}INSERT INTO project_io_palette_ensures(operation_id,project_id,brand,credential_key,source_key,previous_generation,authority_json,created_at_ms)
SELECT ?,p.id,?,?,c.source_key,c.source_generation,?,t.now_ms ${guard.select.slice('SELECT p.id '.length)} AND COALESCE(p.namespace,p.subdomain)=?`)
      .bind(...guard.values.slice(0, 4), id, brand, credentialKey, JSON.stringify(check), ...guard.values.slice(4), brand).run();
    if (result.meta.changes !== 1) throw new IdentityError('FORBIDDEN');
    const row = await db.prepare('SELECT previous_generation,next_generation FROM project_io_palette_ensures WHERE operation_id=?').bind(id)
      .first<{ previous_generation: number; next_generation: number }>();
    const at = now();
    if (!row || !Number.isSafeInteger(at) || at < check.checkedAtMs || at >= deadline) throw new IdentityError('FORBIDDEN');
    return { previous: row.previous_generation, next: row.next_generation };
  } catch (error) {
    throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  }
}
