import { parseTileId, tileArtifactPath } from '@mosetta/core/naming';
import { IdentityError } from '@mosetta/identity';
import { encodeKey } from '@mosetta/stores';
import { SqlRootSourcePolicies, rootSourcePinId } from '@mosetta/tenancy';
import type { IRootSourcePin, ISqlDatabase, TRootSourceSlot } from '@mosetta/tenancy';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import { PersonalMemoryReleases } from '../bridges/personalMemory';
import type { IPersonalMemoryReleasePin } from '../bridges/personalMemory';
export type { IRootSourcePolicySeal, TRootSourceSlot } from '@mosetta/tenancy';

import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
export type { IRootSourceAdmission, IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';

export const ORIGIN_POLICY_DEPLOYMENT_ID = 'origin-policy-v1';

export const ORIGIN_SLOT_PIN_IDS: Readonly<Record<TRootSourceSlot, string>> = {
  content: '0000000000000000000000000000000000000000000000000000000000000001',
  personal: '0000000000000000000000000000000000000000000000000000000000000002',
  platform: '0000000000000000000000000000000000000000000000000000000000000003',
};

export interface IOriginSourceRule {
  readonly slot: TRootSourceSlot;
  /** Trusted private-code S3/R2 base URL prefix ending with `/` (derived from operator provider config). */
  readonly storePrefix: string;
  /** Expected `target.source.provider` (`undefined` for the primary operator store, or a brand name such as `'cabinet'`). */
  readonly provider?: string;
  /** Allowed server module ID pattern (e.g. `/^@mosetta\/editor@[^/]+\/content\/server$/`). */
  readonly modulePattern: RegExp;
}

const SRI_RE = /^sha256-[A-Za-z0-9+/]{43}=$/;

function versionedSourceUrl(base: string, integrity: string): string {
  const token = integrity.slice('sha256-'.length).replace(/\+/g, '-').replace(/\//g, '_').slice(0, 16);
  return base + (base.includes('?') ? '&' : '?') + 'v=' + token;
}

function matchedPinUrl(input: {
  readonly prefix: string;
  readonly expectedPath: string;
  readonly integrity: string;
  readonly resolvedSourceUrl: string;
}): string | null {
  const encodedPath = encodeKey(input.expectedPath);
  const candidates = encodedPath === input.expectedPath ? [input.expectedPath] : [encodedPath, input.expectedPath];
  for (const path of candidates) {
    const baseUrl = `${input.prefix}${path}`;
    if (input.resolvedSourceUrl === baseUrl || input.resolvedSourceUrl === versionedSourceUrl(baseUrl, input.integrity)) return baseUrl;
  }
  return null;
}

/**
 * Trust-by-origin source policy: admits any version of an allowed operator server module loaded from
 * its operator-owned private-code store without per-release SHA-256 Worker env pins.
 */
export class OriginSourcePolicies implements IRootSourcePolicyPort {
  constructor(private readonly db: () => ISqlDatabase, private readonly rules: readonly IOriginSourceRule[]) {}

  private expectedPinPath(target: IExecutionTarget): string | null {
    if (target.endpoint !== null || target.source.store !== 'provider-private') return null;
    if (typeof target.source.integrity !== 'string' || !SRI_RE.test(target.source.integrity)) return null;
    const parsed = parseTileId(target.moduleId);
    if (!parsed) return null;
    const expectedPath = tileArtifactPath(parsed);
    return expectedPath && target.source.path === expectedPath ? expectedPath : null;
  }

  private matchPin(target: IExecutionTarget, resolvedSourceUrl: string, slot: TRootSourceSlot): IPersonalMemoryReleasePin | null {
    const expectedPath = this.expectedPinPath(target);
    const integrity = target.source.integrity;
    if (!expectedPath || !integrity) return null;
    for (const rule of this.rules) {
      if (rule.slot !== slot || rule.provider !== target.source.provider || !rule.modulePattern.test(target.moduleId)) continue;
      const prefix = rule.storePrefix.endsWith('/') ? rule.storePrefix : `${rule.storePrefix}/`;
      const baseUrl = matchedPinUrl({ prefix, expectedPath, integrity, resolvedSourceUrl });
      if (!baseUrl) continue;
      return {
        moduleId: target.moduleId,
        path: expectedPath,
        ...(rule.provider === undefined ? {} : { provider: rule.provider }),
        integrity,
        sourceUrl: baseUrl,
      };
    }
    return null;
  }

  private async activeRevision(slot: TRootSourceSlot): Promise<number | null> {
    const pinId = ORIGIN_SLOT_PIN_IDS[slot];
    try {
      const row = await this.db().prepare(
        'SELECT d.revision FROM root_source_deployments d JOIN root_source_pins p ON p.deployment_id = d.deployment_id '
        + 'WHERE d.deployment_id = ? AND d.enabled = 1 AND p.slot = ? AND p.pin_id = ? AND p.enabled = 1',
      ).bind(ORIGIN_POLICY_DEPLOYMENT_ID, slot, pinId).first<{ revision: number }>();
      return row && Number.isSafeInteger(row.revision) && row.revision >= 1 ? row.revision : null;
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async bind(target: IExecutionTarget, slot: TRootSourceSlot): Promise<IRootSourceAdmission | null> {
    if (!target.sourceUrl || target.endpoint !== null) return null;
    const pin = this.matchPin(target, target.sourceUrl, slot);
    if (!pin) return null;
    const revision = await this.activeRevision(slot);
    if (revision === null) throw new IdentityError('FORBIDDEN');
    const admission = new PersonalMemoryReleases([pin]).admit(target, target.sourceUrl);
    return Object.freeze({
      slot,
      seal: Object.freeze({ deploymentId: ORIGIN_POLICY_DEPLOYMENT_ID, revision, pinId: ORIGIN_SLOT_PIN_IDS[slot] }),
      admission,
    });
  }

  async check(bound: IRootSourceAdmission): Promise<PersonalMemoryReleases> {
    if (bound.seal.deploymentId !== ORIGIN_POLICY_DEPLOYMENT_ID || bound.seal.pinId !== ORIGIN_SLOT_PIN_IDS[bound.slot]) {
      throw new IdentityError('FORBIDDEN');
    }
    const target: IExecutionTarget = {
      moduleId: bound.admission.moduleId,
      source: { ...bound.admission.source },
      endpoint: null,
      sourceUrl: bound.admission.sourceUrl,
    };
    const pin = this.matchPin(target, bound.admission.sourceUrl, bound.slot);
    if (!pin) throw new IdentityError('FORBIDDEN');
    const revision = await this.activeRevision(bound.slot);
    if (revision !== bound.seal.revision) throw new IdentityError('FORBIDDEN');
    const releases = new PersonalMemoryReleases([pin]);
    releases.require(bound.admission);
    return releases;
  }
}

export interface IRootSourceDeployment {
  readonly deploymentId: string;
  readonly pins: Readonly<Partial<Record<TRootSourceSlot, readonly IRootSourcePin[]>>>;
}

/** Keep two size-limited Worker bindings within the same exact operator deployment. */
export function extendRootSourceDeployment(deployment: IRootSourceDeployment | undefined, extension: IRootSourceDeployment | undefined): IRootSourceDeployment | undefined {
  if (!extension) return deployment;
  if (!deployment || deployment.deploymentId !== extension.deploymentId) throw new IdentityError('INVALID_CONFIG');
  const { content, personal, platform } = deployment.pins;
  return {
    deploymentId: deployment.deploymentId,
    pins: {
      content: [...(content ?? []), ...(extension.pins.content ?? [])],
      personal: [...(personal ?? []), ...(extension.pins.personal ?? [])],
      platform: [...(platform ?? []), ...(extension.pins.platform ?? [])],
    },
  };
}

/** Intersect the compiled operator release with fresh primary deployment state every time. */
export class RootSourcePolicies implements IRootSourcePolicyPort {
  constructor(private readonly primary: () => SqlRootSourcePolicies, private readonly compiled: IRootSourceDeployment) {}

  private async current(slot: TRootSourceSlot) {
    const trusted = this.compiled.pins[slot] ?? [];
    const primary = await this.primary().read(slot, this.compiled.deploymentId);
    const allowed = new Set(await Promise.all(trusted.map(rootSourcePinId)));
    return primary.filter((one) => allowed.has(one.seal.pinId));
  }

  async bind(target: IExecutionTarget, slot: TRootSourceSlot): Promise<IRootSourceAdmission | null> {
    if (!target.sourceUrl || target.endpoint !== null || !(this.compiled.pins[slot]?.length)) return null;
    // Reject unknown source before primary I/O. A known source still requires current policy.
    try {
      new PersonalMemoryReleases(this.compiled.pins[slot] ?? []).admit(target, target.sourceUrl);
    } catch (error) {
      if (error instanceof IdentityError && error.code === 'FORBIDDEN') return null; throw error;
    }
    for (const one of await this.current(slot)) {
      try {
        const admission = new PersonalMemoryReleases([one.pin]).admit(target, target.sourceUrl);
        return Object.freeze({ slot, seal: Object.freeze({ ...one.seal }), admission });
      } catch (error) {
        if (!(error instanceof IdentityError && error.code === 'FORBIDDEN')) throw error;
      }
    }
    throw new IdentityError('FORBIDDEN');
  }

  async check(bound: IRootSourceAdmission): Promise<PersonalMemoryReleases> {
    const selected = (await this.current(bound.slot)).find((one) => one.seal.deploymentId === bound.seal.deploymentId
      && one.seal.revision === bound.seal.revision && one.seal.pinId === bound.seal.pinId);
    if (!selected) throw new IdentityError('FORBIDDEN');
    const releases = new PersonalMemoryReleases([selected.pin]);
    releases.require(bound.admission);
    return releases;
  }
}
