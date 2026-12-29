import { TenancyStorageError } from './errors';
import type { IProjectRecord } from './model';
import type {
  IHandlerRuntimeContext,
  IProjectRuntimeContext,
  IProjectRuntimeContexts,
  IRuntimeContextTarget,
  THandlerRuntimeContextPolicy,
} from './registry';
import { SqlHelpers } from './sql/database';
import type { ISqlDatabase } from './sql/database';
import { OWNED_PROJECT_IDS } from './sqlRoles';

const MAX_HANDLERS_PER_PROJECT = 1024;
const MAX_TARGET_ID_LENGTH = 512;

interface IStoredHandlerContext {
  readonly policy: THandlerRuntimeContextPolicy;
  readonly revision: number;
}

const isProjectPolicy = (value: unknown): value is IProjectRuntimeContext['policy'] => value === 'isolated' || value === 'reusable';

const isHandlerPolicy = (value: unknown): value is THandlerRuntimeContextPolicy => value === 'inherit' || isProjectPolicy(value);

const isNonNegativeRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isValidProjectRow = (row: IProjectRuntimeContext | null): row is IProjectRuntimeContext => row !== null
  && isProjectPolicy(row.policy)
  && isNonNegativeRevision(row.revision);

const isValidHandlerRow = (row: IHandlerRuntimeContext | null): row is IHandlerRuntimeContext => isValidProjectRow(row)
  && isHandlerPolicy(row.handlerPolicy)
  && isNonNegativeRevision(row.handlerRevision);

const isValidTarget = (target: unknown): target is IRuntimeContextTarget => {
  if (typeof target !== 'object' || target === null) return false;
  const { kind, id } = target as { kind?: unknown; id?: unknown };
  return (kind === 'ssr' || kind === 'action')
    && typeof id === 'string'
    && id.length >= 1
    && id.length <= MAX_TARGET_ID_LENGTH;
};

const handlerKey = (target: IRuntimeContextTarget): string => `${target.kind}:${target.id}`;

const nextHandlerRevision = (
  prior: IStoredHandlerContext | undefined,
  policy: THandlerRuntimeContextPolicy,
): number => {
  if (!prior) return policy === 'inherit' ? 0 : 1;
  return prior.policy === policy ? prior.revision : prior.revision + 1;
};

/** The registry, not the per-worker graph or any guest request, decides the effective preference. */
export class SqlProjectRuntimeContexts implements IProjectRuntimeContexts {
  constructor(private readonly db: ISqlDatabase) {}

  read(id: string): Promise<IProjectRuntimeContext>;
  read(id: string, target: IRuntimeContextTarget): Promise<IHandlerRuntimeContext>;
  read(id: string, target?: IRuntimeContextTarget): Promise<IProjectRuntimeContext>;
  async read(id: string, target?: IRuntimeContextTarget): Promise<IProjectRuntimeContext> {
    if (target === undefined) {
      // Only a successful lookup of a legacy project may imply reusable.
      const row = await this.db.prepare(`SELECT COALESCE(c.policy, 'reusable') AS policy, COALESCE(c.revision, 0) AS revision
        FROM projects p LEFT JOIN project_runtime_contexts c ON c.project_id = p.id
        WHERE p.id = ? AND p.status = 'active' AND NOT EXISTS (SELECT 1 FROM project_retirements WHERE project_id = p.id)`)
        .bind(id).first<IProjectRuntimeContext>();
      if (!isValidProjectRow(row)) throw new TenancyStorageError('Project runtime context unavailable');
      return { policy: row.policy, revision: row.revision };
    }
    if (!isValidTarget(target)) throw new TenancyStorageError('Invalid runtime context target');
    const row = await this.db.prepare(`SELECT
        CASE WHEN h.policy IN ('isolated', 'reusable') THEN h.policy ELSE COALESCE(c.policy, 'reusable') END AS policy,
        COALESCE(c.revision, 0) AS revision,
        COALESCE(h.policy, 'inherit') AS handlerPolicy,
        COALESCE(h.revision, 0) AS handlerRevision
      FROM projects p
      LEFT JOIN project_runtime_contexts c ON c.project_id = p.id
      LEFT JOIN project_handler_runtime_contexts h
        ON h.project_id = p.id AND h.target_kind = ? AND h.target_id = ?
      WHERE p.id = ? AND p.status = 'active' AND NOT EXISTS (SELECT 1 FROM project_retirements WHERE project_id = p.id)`)
      .bind(target.kind, target.id, id).first<IHandlerRuntimeContext>();
    if (!isValidHandlerRow(row)) throw new TenancyStorageError('Project runtime context unavailable');
    return {
      policy: row.policy,
      revision: row.revision,
      handlerPolicy: row.handlerPolicy,
      handlerRevision: row.handlerRevision,
    };
  }

  async set(id: string, actorId: string, policy: IProjectRuntimeContext['policy']): Promise<boolean> {
    if (!isProjectPolicy(policy)) return false;
    const result = await this.db.prepare(`INSERT INTO project_runtime_contexts (project_id, policy)
      SELECT id, ? FROM projects WHERE id = ? AND status = 'active' AND id IN ${OWNED_PROJECT_IDS}
      ON CONFLICT(project_id) DO UPDATE SET policy = excluded.policy,
      revision = project_runtime_contexts.revision + (project_runtime_contexts.policy <> excluded.policy)`)
      .bind(policy, id, actorId).run();
    return SqlHelpers.changed(result) === 1;
  }

  async setHandler(
    ...args: [id: string, actorId: string, target: IRuntimeContextTarget, policy: THandlerRuntimeContextPolicy]
  ): Promise<boolean> {
    const [id, actorId, target, policy] = args;
    if (!isValidTarget(target) || !isHandlerPolicy(policy)) return false;
    const result = await this.db.prepare(`INSERT INTO project_handler_runtime_contexts (project_id, target_kind, target_id, policy, revision)
      SELECT id, ?, ?, ?, CASE WHEN ? = 'inherit' THEN 0 ELSE 1 END
      FROM projects
      WHERE id = ? AND status = 'active' AND id IN ${OWNED_PROJECT_IDS}
        AND (
          EXISTS (
            SELECT 1 FROM project_handler_runtime_contexts existing
            WHERE existing.project_id = projects.id AND existing.target_kind = ? AND existing.target_id = ?
          )
          OR (SELECT COUNT(*) FROM project_handler_runtime_contexts count_rows WHERE count_rows.project_id = projects.id) < ${MAX_HANDLERS_PER_PROJECT}
        )
      ON CONFLICT(project_id, target_kind, target_id) DO UPDATE SET
        policy = excluded.policy,
        revision = project_handler_runtime_contexts.revision + (project_handler_runtime_contexts.policy <> excluded.policy)`)
      .bind(target.kind, target.id, policy, policy, id, actorId, target.kind, target.id).run();
    return SqlHelpers.changed(result) === 1;
  }
}

/** Memory projects are all created in-process, so there are no pre-migration rows. */
export class MemoryProjectRuntimeContexts implements IProjectRuntimeContexts {
  private readonly values = new Map<string, IProjectRuntimeContext>();

  private readonly handlers = new Map<string, Map<string, IStoredHandlerContext>>();

  constructor(
    private readonly projects: ReadonlyMap<string, IProjectRecord>,
    private readonly ownsProject: (id: string, actor: string) => boolean,
  ) {}

  clearProject(id: string): void {
    this.values.delete(id);
    this.handlers.delete(id);
  }

  read(id: string): Promise<IProjectRuntimeContext>;
  read(id: string, target: IRuntimeContextTarget): Promise<IHandlerRuntimeContext>;
  read(id: string, target?: IRuntimeContextTarget): Promise<IProjectRuntimeContext>;
  read(id: string, target?: IRuntimeContextTarget): Promise<IProjectRuntimeContext> {
    if (target !== undefined && !isValidTarget(target)) {
      return Promise.reject(new TenancyStorageError('Invalid runtime context target'));
    }
    const p = this.projects.get(id);
    if (p?.status !== 'active' || p.retired) {
      return Promise.reject(new TenancyStorageError('Project runtime context unavailable'));
    }
    const project = this.values.get(id) ?? { policy: 'isolated', revision: 1 };
    if (target === undefined) return Promise.resolve({ policy: project.policy, revision: project.revision });
    const handler = this.handlers.get(id)?.get(handlerKey(target)) ?? { policy: 'inherit', revision: 0 };
    return Promise.resolve({
      policy: handler.policy === 'inherit' ? project.policy : handler.policy,
      revision: project.revision,
      handlerPolicy: handler.policy,
      handlerRevision: handler.revision,
    });
  }

  set(id: string, actorId: string, policy: IProjectRuntimeContext['policy']): Promise<boolean> {
    const p = this.projects.get(id);
    if (p?.status !== 'active' || p.retired || !this.ownsProject(id, actorId)) return Promise.resolve(false);
    if (!isProjectPolicy(policy)) return Promise.resolve(false);
    const prior = this.values.get(id) ?? { policy: 'isolated', revision: 1 };
    if (prior.policy !== policy) this.values.set(id, { policy, revision: prior.revision + 1 });
    return Promise.resolve(true);
  }

  setHandler(
    ...args: [id: string, actorId: string, target: IRuntimeContextTarget, policy: THandlerRuntimeContextPolicy]
  ): Promise<boolean> {
    const [id, actorId, target, policy] = args;
    const p = this.projects.get(id);
    if (p?.status !== 'active' || p.retired || !this.ownsProject(id, actorId)) return Promise.resolve(false);
    if (!isValidTarget(target) || !isHandlerPolicy(policy)) return Promise.resolve(false);
    const key = handlerKey(target);
    let projectHandlers = this.handlers.get(id);
    const prior = projectHandlers?.get(key);
    if (!prior && (projectHandlers?.size ?? 0) >= MAX_HANDLERS_PER_PROJECT) return Promise.resolve(false);
    if (!projectHandlers) {
      projectHandlers = new Map<string, IStoredHandlerContext>();
      this.handlers.set(id, projectHandlers);
    }
    projectHandlers.set(key, { policy, revision: nextHandlerRevision(prior, policy) });
    return Promise.resolve(true);
  }
}
