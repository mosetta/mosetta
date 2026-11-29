import { SqlRegistry } from '@mosetta/tenancy';
import { parseStoreConnectors, publicBaseOf } from '@mosetta/stores';
import { contentStoreOf, platformDistributionsOf, providersFor, removalStoresOf } from '@mosetta/host-platform/platform';
import type { IPlatformDistribution, IProvisioning } from '@mosetta/host-platform/platform';
import { projectPermissions } from '@mosetta/host-platform/permissions';
import type { IDatabase, ISecrets } from '@mosetta/server-action/server';
import { CabinetError } from './cabinetErrors';

const DISTRIBUTIONS_TTL_MS = 60_000;

export const NO_PROVISIONING = 'the project keeps no PLATFORM_PROVIDERS among its secrets';

export interface IResolvedProvisioning {
  readonly p: IProvisioning;
  readonly template: readonly unknown[];
}

/** Builds platform provisioning configuration from cabinet secrets and caches public distribution catalogs. */
export class PlatformProvisioning {
  private static distributionsCache: { at: number; base: string; list: readonly IPlatformDistribution[] } | null = null;

  static async resolve(db: IDatabase, secrets: ISecrets, request: Request): Promise<IResolvedProvisioning | null> {
    const [raw, templateProject, newcomer] = await Promise.all([
      secrets.get('PLATFORM_PROVIDERS'),
      secrets.get('TEMPLATE_PROJECT'),
      secrets.get('NEWCOMER_PROJECT_LIMIT'),
    ]);
    if (!raw) return null;
    const template = JSON.parse(raw) as unknown;
    if (!Array.isArray(template) || !template.length) {
      throw new CabinetError('PLATFORM_PROVIDERS holds no store entry', { status: 500, exposure: 'internal' });
    }
    const codeBase = publicBaseOf(parseStoreConnectors(template));
    const limit = Number(newcomer);
    const p: IProvisioning = {
      registry: new SqlRegistry(db),
      permissions: (project) => projectPermissions.read(providersFor(template, project), project.disabledDistributions),
      contentOf: (project) => contentStoreOf(template, project),
      removalOf: (project) => removalStoresOf(template, project),
      templateSubdomain: (templateProject ?? '').trim().toLowerCase() || 'template',
      projectsDomain: new URL(request.url).hostname.split('.').slice(1).join('.'),
      platformDomain: null,
      ...(codeBase ? { distributions: () => PlatformProvisioning.fetchDistributions(codeBase.endsWith('/') ? codeBase : `${codeBase}/`) } : {}),
      ...(Number.isFinite(limit) && limit > 0 ? { newcomerLimit: limit } : {}),
    };
    return { p, template };
  }

  private static async fetchDistributions(base: string): Promise<readonly IPlatformDistribution[]> {
    const cached = PlatformProvisioning.distributionsCache;
    if (cached && cached.base === base && Date.now() - cached.at < DISTRIBUTIONS_TTL_MS) {
      return cached.list;
    }
    const res = await fetch(`${base}modules.json`);
    if (!res.ok) {
      throw new CabinetError(`the platform's catalog: ${res.status}`, { status: res.status, exposure: 'internal' });
    }
    const list = platformDistributionsOf(await res.json(), base);
    PlatformProvisioning.distributionsCache = { at: Date.now(), base, list };
    return list;
  }
}

/** @deprecated Use `PlatformProvisioning.resolve(db, secrets, request)` instead. */
export function provisioningOf(db: IDatabase, secrets: ISecrets, request: Request): Promise<IResolvedProvisioning | null> {
  return PlatformProvisioning.resolve(db, secrets, request);
}
