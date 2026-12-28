import { TenancyStorageError } from './errors';
import type { IProjectRecord } from './model';
import type { IProjectRuntimeContext, IProjectRuntimeContexts } from './registry';
import { SqlHelpers } from './sql/database';
import type { ISqlDatabase } from './sql/database';
import { OWNED_PROJECT_IDS } from './sqlRoles';

/** The registry, not the per-worker graph or any guest request, decides the effective preference. */
export class SqlProjectRuntimeContexts implements IProjectRuntimeContexts {
  constructor(private readonly db: ISqlDatabase) {}

  async read(id: string): Promise<IProjectRuntimeContext> {
    // Only a successful lookup of a legacy project may imply reusable.
    const row = await this.db.prepare(`SELECT COALESCE(c.policy, 'reusable') AS policy, COALESCE(c.revision, 0) AS revision
      FROM projects p LEFT JOIN project_runtime_contexts c ON c.project_id = p.id
      WHERE p.id = ? AND p.status = 'active' AND NOT EXISTS (SELECT 1 FROM project_retirements WHERE project_id = p.id)`)
      .bind(id).first<IProjectRuntimeContext>();
    if (!row || (row.policy !== 'isolated' && row.policy !== 'reusable') || !Number.isSafeInteger(row.revision) || row.revision < 0) {
      throw new TenancyStorageError('Project runtime context unavailable');
    }
    return row;
  }

  async set(id: string, actorId: string, policy: IProjectRuntimeContext['policy']): Promise<boolean> {
    if (policy !== 'isolated' && policy !== 'reusable') return false;
    const result = await this.db.prepare(`INSERT INTO project_runtime_contexts (project_id, policy)
      SELECT id, ? FROM projects WHERE id = ? AND status = 'active' AND id IN ${OWNED_PROJECT_IDS}
      ON CONFLICT(project_id) DO UPDATE SET policy = excluded.policy,
      revision = project_runtime_contexts.revision + (project_runtime_contexts.policy <> excluded.policy)`)
      .bind(policy, id, actorId).run();
    return SqlHelpers.changed(result) === 1;
  }
}

/** Memory projects are all created in-process, so there are no pre-migration rows. */
export class MemoryProjectRuntimeContexts implements IProjectRuntimeContexts {
  private readonly values = new Map<string, IProjectRuntimeContext>();

  constructor(
    private readonly projects: ReadonlyMap<string, IProjectRecord>,
    private readonly ownsProject: (id: string, actor: string) => boolean,
  ) {}

  clearProject(id: string): void {
    this.values.delete(id);
  }

  read(id: string): Promise<IProjectRuntimeContext> {
    const p = this.projects.get(id);
    if (p?.status !== 'active' || p.retired) return Promise.reject(new TenancyStorageError('Project runtime context unavailable'));
    return Promise.resolve({ ...(this.values.get(id) ?? { policy: 'isolated', revision: 1 }) });
  }

  set(id: string, actorId: string, policy: IProjectRuntimeContext['policy']): Promise<boolean> {
    const p = this.projects.get(id);
    if (p?.status !== 'active' || p.retired || !this.ownsProject(id, actorId)) return Promise.resolve(false);
    if (policy !== 'isolated' && policy !== 'reusable') return Promise.resolve(false);
    const prior = this.values.get(id) ?? { policy: 'isolated', revision: 1 };
    if (prior.policy !== policy) this.values.set(id, { policy, revision: prior.revision + 1 });
    return Promise.resolve(true);
  }
}
