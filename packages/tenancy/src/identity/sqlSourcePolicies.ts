import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';

export type TRootSourceSlot = 'personal' | 'platform' | 'content';
export interface IRootSourcePolicySeal {
  readonly deploymentId: string;
  readonly revision: number;
  readonly pinId: string;
}
export interface IRootSourcePin {
  readonly moduleId: string;
  readonly path: string;
  readonly provider?: string;
  readonly integrity: string;
  readonly sourceUrl: string;
}
export interface ISealedRootSourcePin {
  readonly seal: IRootSourcePolicySeal;
  readonly pin: IRootSourcePin;
}

/** Versioned exact source identity; a namespace or a hash alone is never sufficient. */
export function rootSourcePinId(pin: IRootSourcePin): Promise<string> {
  return ProjectCataloguePolicy.hash(JSON.stringify([pin.moduleId, 'provider-private', pin.path, pin.provider ?? null, pin.integrity, pin.sourceUrl]));
}

export const ROOT_SOURCE_POLICY_GUARD = `EXISTS (SELECT 1 FROM root_source_deployments d JOIN root_source_pins p
  ON p.deployment_id = d.deployment_id WHERE d.deployment_id = ? AND d.revision = ? AND d.enabled = 1
  AND p.slot = ? AND p.pin_id = ? AND p.enabled = 1)`;
export const rootSourceGuardValues = (slot: TRootSourceSlot, seal: IRootSourcePolicySeal): readonly unknown[] => [seal.deploymentId, seal.revision, slot, seal.pinId];

/** An event-local primary reader. It never caches deployment policy, SQL transports or failures. */
export class SqlRootSourcePolicies {
  constructor(private readonly db: ISqlDatabase) {}

  async read(slot: TRootSourceSlot, deploymentId: string): Promise<readonly ISealedRootSourcePin[]> {
    try {
      const { results } = await this.db.prepare(`SELECT d.revision, p.pin_id, p.module_id, p.path, p.provider, p.integrity, p.source_url
        FROM root_source_deployments d JOIN root_source_pins p ON p.deployment_id = d.deployment_id
        WHERE d.deployment_id = ? AND d.enabled = 1 AND p.slot = ? AND p.enabled = 1`).bind(deploymentId, slot)
        .all<{ revision: number; pin_id: string; module_id: string; path: string; provider: string | null; integrity: string; source_url: string }>();
      const found: ISealedRootSourcePin[] = [];
      for (const row of results) {
        const pin: IRootSourcePin = { moduleId: row.module_id, path: row.path, ...(row.provider === null ? {} : { provider: row.provider }), integrity: row.integrity, sourceUrl: row.source_url };
        if (!Number.isSafeInteger(row.revision) || row.revision < 1 || await rootSourcePinId(pin) !== row.pin_id) throw new IdentityError('IDENTITY_UNAVAILABLE');
        found.push({ seal: { deploymentId, revision: row.revision, pinId: row.pin_id }, pin });
      }
      return found;
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
