import { IdentityError } from '@mosetta/identity';
import { SqlRootSourcePolicies, rootSourcePinId } from '@mosetta/tenancy';
import type { IRootSourcePin, TRootSourceSlot } from '@mosetta/tenancy';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import { PersonalMemoryReleases } from '../bridges/personalMemory';
export type { IRootSourcePolicySeal, TRootSourceSlot } from '@mosetta/tenancy';

import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
export type { IRootSourceAdmission, IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';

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
