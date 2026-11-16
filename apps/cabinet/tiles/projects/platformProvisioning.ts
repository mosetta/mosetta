// The platform's provisioning as the cabinet project's own server code holds it: the registry over
// this project's database, the platform's store template from its secrets (scope /cabinet:
// PLATFORM_PROVIDERS — the template, a secret; settings TEMPLATE_PROJECT, default `template`, and
// NEWCOMER_PROJECT_LIMIT, default none — by invitation). Shared by the server modules that make,
// remove and read sites (projects, start); never imported by a block.
import { SqlRegistry } from '@mosetta/tenancy';
import { parseStoreConnectors, publicBaseOf } from '@mosetta/stores';
import { contentStoreOf, platformDistributionsOf, providersFor, removalStoresOf } from '@mosetta/cloudflare/provisioning';
import { projectPermissions } from '@mosetta/cloudflare/projectPermissions';
import type { IPlatformDistribution, IProvisioning } from '@mosetta/cloudflare/provisioning';
import type { IDatabase, ISecrets } from '@mosetta/server-action/server';

const DISTRIBUTIONS_TTL_MS = 60_000;
let distributionsKept: { at: number; base: string; list: readonly IPlatformDistribution[] } | null = null;

/** the platform's distributions from its public catalog — what a project may connect; kept a minute */
const distributionsAt = (base: string) => async (): Promise<readonly IPlatformDistribution[]> => {
  if (distributionsKept && distributionsKept.base === base && Date.now() - distributionsKept.at < DISTRIBUTIONS_TTL_MS) return distributionsKept.list;
  const res = await fetch(`${base}modules.json`);
  if (!res.ok) throw new Error(`the platform's catalog: ${res.status}`);
  distributionsKept = { at: Date.now(), base, list: platformDistributionsOf(await res.json(), base) };
  return distributionsKept.list;
};

/** the provisioning and the store template it is made of; null — the template is not set */
export async function provisioningOf(db: IDatabase, secrets: ISecrets, request: Request): Promise<{ readonly p: IProvisioning; readonly template: readonly unknown[] } | null> {
  const [raw, templateProject, newcomer] = await Promise.all([secrets.get('PLATFORM_PROVIDERS'), secrets.get('TEMPLATE_PROJECT'), secrets.get('NEWCOMER_PROJECT_LIMIT')]);
  if (!raw) return null;
  const template = JSON.parse(raw) as unknown;
  if (!Array.isArray(template) || !template.length) throw new Error('PLATFORM_PROVIDERS holds no store entry');
  const codeBase = publicBaseOf(parseStoreConnectors(template));
  const limit = Number(newcomer);
  const p: IProvisioning = {
    registry: new SqlRegistry(db),
    permissions: (project) => projectPermissions.read(providersFor(template, project), project.disabledDistributions),
    contentOf: (project) => contentStoreOf(template, project),
    removalOf: (project) => removalStoresOf(template, project),
    templateSubdomain: (templateProject ?? '').trim().toLowerCase() || 'template',
    // a shared site lives under the domain this one does (`cabinet.<domain>`)
    projectsDomain: new URL(request.url).hostname.split('.').slice(1).join('.'),
    platformDomain: null,
    ...(codeBase ? { distributions: distributionsAt(codeBase.endsWith('/') ? codeBase : `${codeBase}/`) } : {}),
    ...(Number.isFinite(limit) && limit > 0 ? { newcomerLimit: limit } : {}),
  };
  return { p, template };
}

/** what the actions answer while the template is not among the project's secrets */
export const NO_PROVISIONING = 'the project keeps no PLATFORM_PROVIDERS among its secrets';
