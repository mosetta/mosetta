import { boundedContentValidationIssues, ContentError, PublishValidationError } from '@mosetta/content';
import type { IContentMutationTarget, TContentKind, TContentMutationResult } from '@mosetta/content';
import type { DevPlanningTransport, IDevContentPersistence, IOperation, IResource, IState } from './devContentTransport';
import { sha256Hex } from './devUtils';
import { DevContentFailure } from './errors';
import type { ISqlStorage } from './nodeSqlStorage';

export function devContentPersistence(
  sql: ISqlStorage['sql'], isClosed: () => boolean,
): IDevContentPersistence {
  const available = (): void => {
    if (isClosed()) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNAVAILABLE');
  };
  return {
    read: () => {
      available();
      const row = sql.exec<{ json: string }>('SELECT json FROM dev_content_state WHERE id = 1').toArray()[0];
      return row ? JSON.parse(row.json) as IState : null;
    },
    write: (value) => {
      available();
      sql.exec('INSERT INTO dev_content_state (id,json) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET json = excluded.json', JSON.stringify(value));
    },
  };
}

export function readDevContentTarget(storage: ISqlStorage, kind: TContentKind, name: string): IContentMutationTarget | null {
  const state = devContentPersistence(storage.sql, () => false).read();
  if (!state?.initialized || state.active) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
  const resource = state.resources.find((one) => one.state === 'live' && one.kind === kind && one.name === name);
  return resource ? { resourceId: resource.resourceId, incarnation: resource.incarnation, accessVersion: resource.accessVersion } : null;
}

export async function commitDevContentPlan(options: {
  readonly persistence: IDevContentPersistence;
  readonly check: () => void;
  readonly action: string;
  readonly input: Record<string, unknown>;
  readonly resource: IResource;
  readonly state: IState;
  readonly operation: IOperation;
  readonly transport: DevPlanningTransport;
}): Promise<void> {
  const { action, input, resource, state, operation, transport, persistence, check } = options;
  transport.healthy();
  const plan = transport.plan();
  const bytes = JSON.stringify(plan);
  if (new TextEncoder().encode(bytes).length > 16 * 1024 * 1024 || plan.length > 512) {
    throw new ContentError('TOO_LARGE', 'Local content plan is too large');
  }
  operation.plan = plan;
  operation.digest = await sha256Hex(bytes);
  operation.state = 'executing';
  persistence.write(state);
  for (const write of plan) {
    check();
    await transport.apply(write);
    operation.progress += 1;
    persistence.write(state);
  }
  if (action === 'delete') {
    resource.state = 'tombstone';
    resource.accessVersion += 1;
  }
  if (action === 'move') {
    resource.name = (input.name as string | undefined) ?? resource.name;
    resource.scopeId = input.scopeId as string;
    resource.accessVersion += 1;
  }
  operation.state = 'completed';
  state.active = null;
  persistence.write(state);
}

export function devContentMutationFailure(error: unknown, options: {
  readonly persistence: IDevContentPersistence;
  readonly check: () => void;
  readonly state: IState;
  readonly operation: IOperation | null;
  readonly transport: DevPlanningTransport | null;
  readonly created: boolean;
}): TContentMutationResult<Record<string, unknown>> {
  const { state, operation, transport, created } = options;
  if (operation) {
    const definite = operation.state === 'planning'
      && !transport?.failed
      && (error instanceof ContentError || error instanceof PublishValidationError);
    operation.state = definite ? 'cancelled' : 'uncertain';
    if (definite) {
      state.active = null;
      if (created) state.resources.find((one) => one.resourceId === operation.target.resourceId)!.state = 'tombstone';
    } else state.active = operation.id;
    try {
      options.persistence.write(state);
    } catch {
      throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
    }
  }
  if (operation?.state === 'uncertain') throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
  if (error instanceof PublishValidationError) {
    options.check();
    return { ok: false, code: 'PUBLISH_VALIDATION', issues: boundedContentValidationIssues(error.issues) };
  }
  if (error instanceof ContentError) return { ok: false, code: error.code as 'CONFLICT' };
  throw error instanceof DevContentFailure ? error : new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
}
