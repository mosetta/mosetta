import { boundedContentValidationIssues, ContentError, PublishValidationError } from '@mosetta/content';
import type { IContentMutationTarget, TContentMutationResult } from '@mosetta/content';
import type { DevPlanningTransport } from './devContentTransport';
import type {
  IDevContentOperation,
  IDevContentPersistence,
  IDevContentResource,
  IDevContentState,
  TDevContentMutationAction,
} from './devContentTypes';
import { sha256Hex, utf8ByteLength } from './devShared';
import { DevContentFailure } from './errors';

const MAX_PLAN_BYTES = 16 * 1024 * 1024;
const MAX_PLAN_WRITES = 512;

export function reserveOperation(options: {
  readonly state: IDevContentState;
  readonly persistence: IDevContentPersistence;
  readonly action: string;
  readonly target: IContentMutationTarget;
  readonly createdResource?: IDevContentResource;
}): IDevContentOperation {
  const { state, persistence, action, target, createdResource } = options;
  const operation: IDevContentOperation = {
    id: crypto.randomUUID(),
    action,
    target,
    state: 'planning',
    progress: 0,
  };
  state.operations.push(operation);
  state.active = operation.id;
  if (createdResource) state.resources.push(createdResource);
  persistence.write(state);
  return operation;
}

export async function applyPlannedWrites(options: {
  readonly state: IDevContentState;
  readonly operation: IDevContentOperation;
  readonly transport: DevPlanningTransport;
  readonly persistence: IDevContentPersistence;
  readonly check: () => void;
}): Promise<void> {
  const { state, operation, transport, persistence, check } = options;
  transport.healthy();
  const plan = transport.plan();
  const bytes = JSON.stringify(plan);
  if (utf8ByteLength(bytes) > MAX_PLAN_BYTES || plan.length > MAX_PLAN_WRITES) {
    throw new ContentError('TOO_LARGE', 'Local content plan is too large');
  }
  operation.plan = plan;
  operation.digest = await sha256Hex(bytes);
  operation.state = 'executing';
  persistence.write(state);
  for (const write of plan) {
    check();
    await transport.apply(write);
    operation.progress++;
    persistence.write(state);
  }
}

export function applyPostCommitResourceUpdate(
  action: TDevContentMutationAction,
  resource: IDevContentResource,
  input: Record<string, unknown>,
): void {
  if (action === 'delete') {
    resource.state = 'tombstone';
    resource.accessVersion++;
  } else if (action === 'move') {
    resource.name = (input.name as string | undefined) ?? resource.name;
    resource.accessVersion++;
  }
}

export function finalizeMutationError(options: {
  readonly error: unknown;
  readonly state: IDevContentState;
  readonly operation: IDevContentOperation | null;
  readonly transport: DevPlanningTransport | null;
  readonly persistence: IDevContentPersistence;
  readonly check: () => void;
  readonly created: boolean;
}): TContentMutationResult<Record<string, unknown>> {
  const { error, state, operation, transport, persistence, check, created } = options;
  if (operation) {
    const domainFailure = error instanceof ContentError || error instanceof PublishValidationError;
    const definite = operation.state === 'planning' && domainFailure && !transport?.failed;
    operation.state = definite ? 'cancelled' : 'uncertain';
    if (definite) {
      state.active = null;
      if (created) {
        state.resources.find((one) => one.resourceId === operation.target.resourceId)!.state = 'tombstone';
      }
    } else {
      state.active = operation.id;
    }
    try {
      persistence.write(state);
    } catch {
      throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
    }
  }
  if (operation?.state === 'uncertain') throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
  if (error instanceof PublishValidationError) {
    check();
    return { ok: false, code: 'PUBLISH_VALIDATION', issues: boundedContentValidationIssues(error.issues) };
  }
  if (error instanceof ContentError) return { ok: false, code: error.code as 'CONFLICT' };
  throw error instanceof DevContentFailure ? error : new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
}
