import { requiresPaletteConsent } from './paletteMcp';
import { parseTileId } from '@mosetta/core/naming';
import type { IExecutionTarget, IRequestExecution, TRequestStoreGrant } from '@mosetta/server/factoryGate';
import { PRIMARY_TILE_HOST } from '@mosetta/stores';
import type { IPaletteCapabilityPolicy, IProjectRecord } from '@mosetta/tenancy';
import { capabilityForbiddenResponse, evaluateCapabilities } from './hostExecution';
import type { ICapabilityEvaluation } from './hostExecution';

export interface IProjectCapabilityAdmission {
  readonly evaluation: ICapabilityEvaluation;
  readonly external: boolean;
  readonly controlled: boolean;
}

export type TProjectCapabilityAdmission = (target: IExecutionTarget) => Promise<IProjectCapabilityAdmission | Response>;

const deny = (code: string, message: string): Response => Response.json({ error: { code, message } }, {
  status: 403, headers: { 'cache-control': 'no-store' },
});

function externalApprovalFailure(
  ...[project, source, parsed, stored, target]: [IProjectRecord, string, ReturnType<typeof parseTileId>, IPaletteCapabilityPolicy | undefined, IExecutionTarget]
): Response | null {
  const host = project.externalTileHosts?.find(({ id }) => source === `ext/${id}`);
  const pin = host?.pin;
  if (!host?.enabled || !host.allowServerActions || !parsed || !stored || !pin
    || pin.palette !== parsed.pkg || pin.version !== parsed.version || stored.version !== parsed.version) {
    return deny('PALETTE_SERVER_NOT_APPROVED', 'This palette release has no server approval');
  }
  return target.capabilities === undefined
    ? deny('PALETTE_ACTION_UNDECLARED', 'External server actions must declare their host capabilities') : null;
}

function missingConsent(target: IExecutionTarget, source: string, stored?: IPaletteCapabilityPolicy): boolean {
  return source !== PRIMARY_TILE_HOST || !stored || !target.capabilities?.includes('host.outbound');
}

/** Enforces grants for the real routed module and source on the project's action snapshot. */
export function projectCapabilityAdmissionOf(readProject: () => Promise<IProjectRecord | null>): TProjectCapabilityAdmission {
  return async (target) => {
    const project = await readProject();
    if (!project || project.status !== 'active' || project.ready !== true) {
      return deny('PROJECT_UNAVAILABLE', 'This project is unavailable');
    }
    const source = target.source.provider ?? PRIMARY_TILE_HOST;
    const parsed = parseTileId(target.moduleId);
    const stored = project.paletteCapabilities?.find((row) => row.source === source && row.palette === parsed?.pkg);
    if (parsed && (project.disabledDistributions?.includes(parsed.pkg)
      || (requiresPaletteConsent(parsed.pkg) && missingConsent(target, source, stored)))) {
      return deny('PALETTE_NOT_CONNECTED', 'The palette is not enabled for this project');
    }
    const external = source.startsWith('ext/');
    if (external) {
      const failure = externalApprovalFailure(project, source, parsed, stored, target);
      if (failure) return failure;
    }
    const evaluation = await evaluateCapabilities(target, stored ? (_target, cap) => (
      stored.granted.includes(cap) && (!target.capabilities?.includes(cap) || stored.required.includes(cap))
    ) : undefined);
    if (evaluation.denied) return capabilityForbiddenResponse(evaluation.denied);
    return { evaluation, external, controlled: Boolean(stored) };
  };
}

function readContentOnly(store: TRequestStoreGrant | undefined): TRequestStoreGrant {
  return (...[grant, request, view, assets]) => grant.provider.store === 'content' && store
    ? store({ ...grant, mode: 'read' }, request, view, assets) : null;
}

/** Applies the limits even when a special or technical invocation supplied its own grants. */
export function limitActionGrants(
  execution: IRequestExecution | Response,
  admission: IProjectCapabilityAdmission | undefined,
): IRequestExecution | Response {
  if (!admission || execution instanceof Response) return execution;
  const { evaluation, external, controlled } = admission;
  return {
    ...execution,
    ...(controlled && !evaluation.needsStore ? { store: () => null } : {}),
    ...(!evaluation.needsOutbound ? { callerOutbound: null } : {}),
    ...(evaluation.stripBlock ? { stripBlock: true } : {}),
    ...(external ? {
      store: readContentOnly(evaluation.needsStore ? execution.store : undefined),
      secrets: null, database: null, platform: null, personal: null, code: null,
    } : {}),
  };
}
