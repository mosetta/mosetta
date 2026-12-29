import { COLLECTOR } from '../palettes/installedServices';
import { declaredCapabilities } from '../palettes/externalAction';
import { requiresPaletteConsent } from './paletteMcp';
import { parseTileId } from '@mosetta/core/naming';
import type { IExecutionTarget, IRequestExecution, TRequestStoreGrant } from '@mosetta/server/factoryGate';
import { PRIMARY_TILE_HOST } from '@mosetta/stores';
import type { IPaletteCapabilityPolicy, IProjectRecord } from '@mosetta/tenancy';
import { isTrustedSystemPaletteSource } from '../palettes/systemPaletteOwners';
import type { TTrustedServiceSources } from '../palettes/systemPaletteOwners';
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

function missingConsent(
  target: IExecutionTarget,
  context: {
    readonly source: string;
    readonly palette: string;
    readonly stored?: IPaletteCapabilityPolicy;
    readonly trustedSources?: TTrustedServiceSources;
  },
): boolean {
  if (!isTrustedSystemPaletteSource(context.source, context.palette, context.trustedSources) || !context.stored) return true;
  const required = target.capabilities ?? [];
  if (required.length === 0) return context.stored.required.length === 0;
  return !required.every((cap) => context.stored!.required.includes(cap) && context.stored!.granted.includes(cap));
}

// Private system releases have operator defaults. A user palette needs consent to
// this exact release. The content authority still independently checks the source.
function adminAllowed(
  target: IExecutionTarget,
  context: {
    readonly source: string;
    readonly parsed: ReturnType<typeof parseTileId>;
    readonly policy?: IPaletteCapabilityPolicy;
    readonly trustedSources?: TTrustedServiceSources;
  },
): boolean {
  const { source, parsed, policy, trustedSources } = context;
  if (target.optionalCapabilities?.includes('admin.api')) return false;
  const admin = target.capabilities?.includes('admin.api');
  if (parsed?.pkg === '@mosetta/platform' && target.endpoint === null && !admin) return false;
  if (!admin) return true;
  if (!parsed || target.source.store !== 'provider-private') return false;
  if (!isTrustedSystemPaletteSource(source, parsed.pkg, trustedSources)) return false;
  return parsed.pkg === '@mosetta/editor' || parsed.pkg === '@mosetta/platform' || policy?.version === parsed.version;
}

function policyFor(stored?: IPaletteCapabilityPolicy): import('./hostExecution').TCapabilityPolicy | undefined {
  if (!stored) return undefined;
  return (target, cap) => stored.granted.includes(cap) && (!target.capabilities?.includes(cap) || stored.required.includes(cap));
}

function paletteNotConnected(
  project: IProjectRecord,
  target: IExecutionTarget,
  context: {
    readonly source: string;
    readonly parsed: ReturnType<typeof parseTileId>;
    readonly stored?: IPaletteCapabilityPolicy;
    readonly trustedSources?: TTrustedServiceSources;
  },
): boolean {
  const { parsed, source, stored, trustedSources } = context;
  if (!parsed) return false;
  if (project.disabledDistributions?.includes(parsed.pkg)) return true;
  return requiresPaletteConsent(parsed.pkg)
    && missingConsent(target, { source, palette: parsed.pkg, stored, trustedSources });
}

function collectorTarget(
  requested: IExecutionTarget,
  parsed: ReturnType<typeof parseTileId>,
  stored?: IPaletteCapabilityPolicy,
): IExecutionTarget {
  // Pre-transition collector releases still declare host.outbound in their
  // catalog. Normalize the same way as the consent record, only for its
  // exact approved release. Never mutate the shared descriptor.
  const legacy = parsed?.pkg === COLLECTOR.palette && parsed.version === stored?.version
    && requested.capabilities?.some((value: string) => value === 'host.outbound');
  return legacy
    ? { ...requested, capabilities: declaredCapabilities(requested.capabilities) ?? requested.capabilities }
    : requested;
}

/** Enforces grants for the real routed module and source on the project's action snapshot. */
export function projectCapabilityAdmissionOf(
  readProject: () => Promise<IProjectRecord | null>,
  options?: { readonly trustedServiceSources?: TTrustedServiceSources },
): TProjectCapabilityAdmission {
  const trustedSources = options?.trustedServiceSources;
  return async (requested) => {
    const project = await readProject();
    if (!project || project.status !== 'active' || project.ready !== true) {
      return deny('PROJECT_UNAVAILABLE', 'This project is unavailable');
    }
    const source = requested.source.provider ?? PRIMARY_TILE_HOST;
    const parsed = parseTileId(requested.moduleId);
    const stored = project.paletteCapabilities?.find((row) => row.source === source && row.palette === parsed?.pkg);
    const target = collectorTarget(requested, parsed, stored);
    if (paletteNotConnected(project, target, { source, parsed, stored, trustedSources })) {
      return deny('PALETTE_NOT_CONNECTED', 'The palette is not enabled for this project');
    }
    if (!adminAllowed(target, { source, parsed, policy: stored, trustedSources })) {
      return capabilityForbiddenResponse('admin.api');
    }
    const external = source.startsWith('ext/');
    if (external) {
      const failure = externalApprovalFailure(project, source, parsed, stored, target);
      if (failure) return failure;
    }
    const evaluation = await evaluateCapabilities(target, policyFor(stored));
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
    ...(controlled && evaluation.databaseMode === 'none' ? { database: null } : {}),
    ...(controlled && !evaluation.needsSecrets ? { secrets: null } : {}),
    ...(external ? {
      store: readContentOnly(evaluation.needsStore ? execution.store : undefined),
      platform: null, personal: null, code: null,
    } : {}),
  };
}
