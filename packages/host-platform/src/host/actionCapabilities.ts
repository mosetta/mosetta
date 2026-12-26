// Declarative ServerAction capability evaluation and lazy per-palette database grant resolution.
import { parseTileId } from '@mosetta/core/naming';
import type { TActionCapability } from '@mosetta/server-action/core';
import type { IExecutionTarget, TDatabaseGrant } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { lazyPaletteDatabaseGrant } from '../capabilities/sqlReadOnlyGuard';
import type { IHostConfig } from './hostConfigTypes';

const OUTBOUND_CAPABILITIES: readonly TActionCapability[] = [
  'host.outbound', 'content.write', 'media.read', 'media.write', 'previews.share',
  'code.read', 'code.manage', 'repositories.read', 'actions.invoke',
];

/** Policy hook controlling whether a target action is allowed a given host capability. */
export type TCapabilityPolicy = (
  target: IExecutionTarget,
  capability: TActionCapability,
) => boolean | Promise<boolean>;

export interface ICapabilityEvaluation {
  readonly denied?: TActionCapability;
  readonly needsStore: boolean;
  readonly needsOutbound: boolean;
  readonly stripBlock: boolean;
  readonly databaseMode: 'none' | 'read' | 'write';
  readonly needsSecrets: boolean;
}

async function evaluateLegacyCapabilities(
  target: IExecutionTarget,
  policy: TCapabilityPolicy | undefined,
): Promise<ICapabilityEvaluation> {
  const [needsStore, needsOutbound, allowBlock] = policy
    ? await Promise.all([
      Promise.resolve(policy(target, 'content.read')),
      Promise.resolve(policy(target, 'host.outbound')),
      Promise.resolve(policy(target, 'block.settings')),
    ])
    : [true, true, true];
  return {
    needsStore: Boolean(needsStore),
    needsOutbound: Boolean(needsOutbound),
    stripBlock: !allowBlock,
    databaseMode: 'write',
    needsSecrets: true,
  };
}

function databaseModeOf(granted: ReadonlySet<TActionCapability>): 'none' | 'read' | 'write' {
  if (granted.has('database.write')) return 'write';
  return granted.has('database.read') ? 'read' : 'none';
}

/** Evaluates declarative action capabilities against an optional per-project policy hook. */
export async function evaluateCapabilities(
  target: IExecutionTarget,
  policy: TCapabilityPolicy | undefined,
): Promise<ICapabilityEvaluation> {
  // Legacy fallback for pre-capability manifests and `@DiServerEndpoint` handlers (no action capabilities array).
  if (target.capabilities === undefined) return evaluateLegacyCapabilities(target, policy);
  const granted = new Set<TActionCapability>();
  for (const cap of target.capabilities) {
    if (policy && !(await policy(target, cap))) {
      return { denied: cap, needsStore: false, needsOutbound: false, stripBlock: true, databaseMode: 'none', needsSecrets: false };
    }
    granted.add(cap);
  }
  for (const cap of target.optionalCapabilities ?? []) {
    if (!policy || (await policy(target, cap))) granted.add(cap);
  }
  const localRead = ['listPages', 'loadPage', 'loadPageDraft', 'projectConfig', 'refreshLiveSite', 'toolListPages', 'toolReadPage', 'toolReadNode'].includes(target.actionName ?? '')
    && parseTileId(target.moduleId)?.pkg === '@mosetta/editor';
  return {
    needsStore: granted.has('content.read'),
    needsOutbound: OUTBOUND_CAPABILITIES.some((cap) => granted.has(cap)) || (granted.has('admin.api') && !localRead),
    stripBlock: !granted.has('block.settings'),
    databaseMode: databaseModeOf(granted),
    needsSecrets: granted.has('secrets'),
  };
}

/** Structured 403 JSON response when a required action capability is withheld by host policy. */
export function capabilityForbiddenResponse(capability: TActionCapability): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: 'FORBIDDEN',
        capability,
        message: `Action capability "${capability}" is disabled by host policy`,
      },
    }),
    { status: 403, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } },
  );
}

/** Resolves the lazy per-palette `TDatabaseGrant` (`(projectId, packageName)` -> 1 isolated SQLite DB, or `null` when undeclared). */
export async function resolveActionDatabaseGrant(options: {
  readonly target: IExecutionTarget;
  readonly evaluation: ICapabilityEvaluation;
  readonly projectId?: string | null;
  readonly databaseGrant?: IHostConfig['databaseGrant'];
  readonly ctx?: IHostContext;
}): Promise<TDatabaseGrant | null> {
  const { target, evaluation, projectId, databaseGrant, ctx } = options;
  if (evaluation.databaseMode === 'none' || !projectId || !databaseGrant) return null;
  const palette = parseTileId(target.moduleId)?.pkg;
  if (!palette) return null;
  return lazyPaletteDatabaseGrant({
    projectId,
    palette,
    databaseGrant,
    ctx,
    readOnly: evaluation.databaseMode === 'read',
  });
}
