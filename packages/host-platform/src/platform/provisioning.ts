import { readSiteIcon, siteIconAddress } from '@mosetta/content/siteIcon';
import { SITE_PERMISSIONS } from '@mosetta/content/access';
import { AccessPolicy, RolePolicy } from '@mosetta/server-action/access';
import type { IOperationDefinition, IProjectAllowance } from '@mosetta/server-action/access';
import { limitOf, subdomainIssue } from '@mosetta/tenancy';
import type { IPerson, IProjectRecord, IProjectRegistry, IRoleGrant, IUserRef } from '@mosetta/tenancy';
import { HostPlatformUnavailableError } from '../errors';
import {
  StoreTemplateError,
  contentDocuments,
  contentStoreOf,
  distributionsIssue,
  errorTextOf,
  hostOf,
  markSiteChanged,
  palettesKeyOf,
  platformDistributionsOf,
  providersFor,
  removalStoresOf,
} from './provisioningStores';
import type {
  IAccountSummary,
  IContentStore,
  IPlatformDistribution,
  IProjectSummary,
  IProvisioning,
  IRemovableStore,
  TDistributionsResult,
  TProvisionResult,
  TRemoveResult,
} from './provisioningStores';

export {
  StoreTemplateError,
  contentDocuments,
  contentStoreOf,
  distributionsIssue,
  hostOf,
  markSiteChanged,
  palettesKeyOf,
  platformDistributionsOf,
  providersFor,
  removalStoresOf,
};
export type {
  IAccountSummary,
  IContentStore,
  IPlatformDistribution,
  IProjectSummary,
  IProvisioning,
  IRemovableStore,
  TDistributionsResult,
  TProvisionResult,
  TRemoveResult,
};

const copied = (key: string): boolean => !/(^|\/)drafts\//.test(key);
const COPY_BATCH = 8;
const REMOVE_BATCH = 16;
const CONFIG_KEY = 'config.json';

async function siteIconOf(p: IProvisioning, project: IProjectRecord): Promise<string | null> {
  try {
    const own = await readSiteIcon(contentDocuments(p.contentOf(project)));
    return own ? `https://${hostOf(project, p)}${siteIconAddress(own.tag)}` : null;
  } catch {
    // fallback: unreadable project icon falls back to null mosaic
    return null;
  }
}

/** What the roles a person holds on a project let them do there. */
export async function mayOn(
  ...args: [registry: Pick<IProjectRegistry, 'roleState'>, projectId: string, grants: readonly IRoleGrant[], operations?: readonly IOperationDefinition[]]
): Promise<IProjectAllowance[]> {
  const [registry, projectId, grants, operations = SITE_PERMISSIONS] = args;
  const state = await registry.roleState(projectId);
  return state ? new RolePolicy(projectId, state.roles, state.scopeIds, operations).expand(grants) : [];
}

/** Whether the person may `permission` on the project, by the roles they hold there. */
export async function mayThere(
  ...args: [registry: Pick<IProjectRegistry, 'roleState'>, projectId: string, person: IUserRef, permission: string, operations?: readonly IOperationDefinition[]]
): Promise<boolean> {
  const [registry, projectId, person, permission, operations = SITE_PERMISSIONS] = args;
  const state = await registry.roleState(projectId);
  if (!state) return false;
  const held = state.members.filter((member) => member.userId === person.id).map(({ roleId }) => ({ roleId }));
  return new AccessPolicy(projectId, state.scopeIds).can({ may: new RolePolicy(projectId, state.roles, state.scopeIds, operations).expand(held) }, permission, '*');
}

const operationsOf = (p: IProvisioning, project: IProjectRecord): Promise<readonly IOperationDefinition[]> => p.permissions
  ? p.permissions(project) : Promise.resolve(SITE_PERMISSIONS);

export async function accountOf(
  ...args: [
    p: IProvisioning,
    person: IPerson,
    access?: (project: IProjectRecord) => Promise<readonly IProjectAllowance[] | null>,
    interactiveQuota?: { readonly owned: number; readonly limit: number },
  ]
): Promise<IAccountSummary> {
  const [p, person, access, interactiveQuota] = args;
  const [user, memberships, distributions] = await Promise.all([
    p.registry.user(person),
    p.registry.listFor(person),
    p.distributions ? p.distributions().catch(() => []) : Promise.resolve([]),
  ]);
  const candidates = memberships.filter(({ project }) => project.status === 'active' && project.ready === true && !project.retired);
  const bounds = access ? new Map(await Promise.all(candidates.map(async ({ project }) => [project.id, await access(project)] as const))) : null;
  const shown = bounds ? candidates.filter(({ project }) => bounds.get(project.id) !== null) : candidates;
  const opCache = new Map<string, Promise<readonly IOperationDefinition[]>>();
  const cachedOperationsOf = (project: IProjectRecord): Promise<readonly IOperationDefinition[]> => {
    if (!p.permissions) return Promise.resolve(SITE_PERMISSIONS);
    const key = JSON.stringify([project.palettes ?? [], project.servedPalettes ?? [], [...(project.disabledDistributions ?? [])].sort()]);
    let held = opCache.get(key);
    if (!held) {
      held = operationsOf(p, project);
      opCache.set(key, held);
    }
    return held;
  };
  const [icons, mays] = await Promise.all([
    Promise.all(shown.map(({ project }) => siteIconOf(p, project))),
    bounds
      ? Promise.resolve(shown.map(({ project }) => bounds.get(project.id)!))
      : Promise.all(shown.map(async ({ project, grants }) => mayOn(p.registry, project.id, grants, await cachedOperationsOf(project)))),
  ]);
  return {
    id: person.id,
    login: person.login,
    limit: interactiveQuota?.limit ?? user?.projectLimit ?? limitOf(p.newcomerLimit),
    owned: interactiveQuota?.owned ?? mays.filter((may) => may.some((one) => one.permission === '*' && one.scopeId === '*')).length,
    projectsDomain: p.projectsDomain,
    projects: shown.map(({ project, grants }, i) => ({
      id: project.id,
      subdomain: project.subdomain,
      namespace: project.namespace,
      host: hostOf(project, p),
      status: project.status,
      mode: project.mode,
      roles: [...new Set(grants.map((grant) => grant.roleId))],
      publicOrigin: project.publicOrigin ?? null,
      icon: icons[i],
      disabledDistributions: project.disabledDistributions ?? [],
      removable: new AccessPolicy(project.id, []).can({ may: mays[i] }, 'site.remove', '*') && project.mode === 'shared' && project.subdomain !== p.templateSubdomain && Boolean(p.supportsRetirement || p.removalOf),
      secrets: new AccessPolicy(project.id, []).can({ may: mays[i] }, 'secrets.manage', '*') && project.mode === 'shared',
    })),
    distributions,
  };
}

export async function setDistributions(
  ...args: [p: IProvisioning, person: IUserRef, projectId: string, disabled: readonly string[]]
): Promise<TDistributionsResult> {
  const [p, person, projectId, disabled] = args;
  const project = await p.registry.byId(projectId);
  if (!project) return { ok: false, code: 'NO_SUCH_PROJECT', message: 'no such project' };
  if (!(await mayThere(p.registry, projectId, person, 'palettes.manage', await operationsOf(p, project)))) {
    return { ok: false, code: 'OWNER_ONLY', message: 'only somebody who manages the project\'s palettes connects distributions' };
  }
  const issue = distributionsIssue(p.distributions ? await p.distributions() : [], disabled);
  if (issue) return { ok: false, ...issue };
  if (!(await p.registry.setDisabledDistributions(projectId, disabled))) {
    return { ok: false, code: 'UNKNOWN_DISTRIBUTION', message: 'not distribution names' };
  }
  return { ok: true };
}

async function seed(p: IProvisioning, template: IProjectRecord, project: IProjectRecord): Promise<void> {
  const from = p.contentOf(template);
  const to = p.contentOf(project);
  const keys = (await from.list('')).map((o) => o.key).filter(copied);
  const own = (text: string): string => text.replaceAll(`_ns_${template.namespace}_t_prefab_`, `_ns_${project.namespace}_t_prefab_`);
  for (let i = 0; i < keys.length; i += COPY_BATCH) {
    await Promise.all(keys.slice(i, i + COPY_BATCH).map(async (key) => {
      const res = await from.get(key);
      if (!res.ok) throw new HostPlatformUnavailableError(`read ${key}: ${res.status}`);
      let body = own(await res.text());
      if (key === CONFIG_KEY) body = JSON.stringify({ ...JSON.parse(body || '{}') as object, namespace: project.namespace });
      if (/^(pages\/[^/]+\/page|prefabs\/[^/]+\/prefab)\.json$/.test(key)) {
        body = JSON.stringify({ ...JSON.parse(body) as object, scopeId: 'common', accessVersion: 1 });
      }
      const written = await to.put(key, body, { contentType: res.headers.get('content-type') ?? 'application/json; charset=utf-8' });
      if (!written.ok) throw new HostPlatformUnavailableError(`write ${key}: ${written.status}`);
    }));
  }
  if (!keys.includes(CONFIG_KEY)) {
    const written = await to.put(CONFIG_KEY, JSON.stringify({ namespace: project.namespace }), { contentType: 'application/json; charset=utf-8' });
    if (!written.ok) throw new HostPlatformUnavailableError(`write ${CONFIG_KEY}: ${written.status}`);
  }
}

export async function provision(p: IProvisioning, person: IUserRef, requested: string): Promise<TProvisionResult> {
  const subdomain = requested.trim().toLowerCase();
  const issue = subdomainIssue(subdomain);
  if (issue) return { ok: false, code: 'INVALID_SUBDOMAIN', message: issue };
  const owner: IUserRef = { id: person.id };

  const candidate = (await p.registry.listFor(owner))
    .find((m) => m.project.subdomain === subdomain && m.project.status === 'provisioning');
  const resumeState = candidate ? await p.registry.roleState(candidate.project.id) : null;
  const mayResume = candidate && resumeState && new RolePolicy(candidate.project.id, resumeState.roles, resumeState.scopeIds, await operationsOf(p, candidate.project))
    .expand(resumeState.members.filter(({ userId }) => userId === person.id).map(({ roleId }) => ({ roleId })))
    .some((one) => one.permission === '*' && one.scopeId === '*');
  let project: IProjectRecord;
  if (mayResume && candidate) {
    project = candidate.project;
  } else {
    const created = await p.registry.create({ subdomain, owner, newcomerLimit: p.newcomerLimit });
    if (!created.ok) return created;
    project = created.project;
  }

  const template = await p.registry.bySubdomain(p.templateSubdomain);
  if (!template) return { ok: false, code: 'TEMPLATE_MISSING', message: `there is no template project (${p.templateSubdomain})` };
  try {
    await seed(p, template, project);
  } catch (error) {
    // fallback: seeding failure is returned as a structured SEED_FAILED outcome
    return { ok: false, code: 'SEED_FAILED', message: `the project's content could not be written — try again (${errorTextOf(error)})` };
  }
  await p.registry.setStatus(project.id, 'active');
  return { ok: true, project: { ...project, status: 'active' } };
}

async function emptied(store: IRemovableStore): Promise<number> {
  const keys = (await store.list('')).map((o) => o.key);
  for (let i = 0; i < keys.length; i += REMOVE_BATCH) {
    await Promise.all(keys.slice(i, i + REMOVE_BATCH).map(async (key) => {
      const res = await store.delete(key);
      if (!res.ok && res.status !== 404) throw new HostPlatformUnavailableError(`delete ${key}: ${res.status}`);
    }));
  }
  return keys.length;
}

/** Removes a shared project after owner confirmation, deletion admission, and emptying its stores. */
export async function removeProject(
  ...args: [p: IProvisioning, person: IUserRef, projectId: string, confirm: string]
): Promise<TRemoveResult> {
  const [p, person, projectId, confirm] = args;
  const project = await p.registry.byId(projectId);
  if (!project) return { ok: false, code: 'NO_SUCH_PROJECT', message: 'no such project' };
  if (!(await mayThere(p.registry, projectId, person, 'site.remove', await operationsOf(p, project)))) {
    return { ok: false, code: 'OWNER_ONLY', message: 'only somebody who may remove the project removes it' };
  }
  if (confirm.trim().toLowerCase() !== project.subdomain) {
    return { ok: false, code: 'CONFIRMATION_MISMATCH', message: `type ${project.subdomain} to remove it` };
  }
  if (project.subdomain === p.templateSubdomain) {
    return { ok: false, code: 'TEMPLATE_PROTECTED', message: 'new projects are copied from this one' };
  }
  if (project.mode !== 'shared') {
    return { ok: false, code: 'DEDICATED_PROJECT', message: 'a dedicated project has code and stores of its own — the platform retires it' };
  }
  if (!p.removalOf) return { ok: false, code: 'REMOVE_FAILED', message: 'projects are not removed on this installation' };
  let stores: readonly IRemovableStore[];
  try {
    stores = p.removalOf(project);
  } catch (error) {
    // fallback: misconfigured or unscoped removal store fails cleanly as REMOVE_FAILED
    return { ok: false, code: 'REMOVE_FAILED', message: errorTextOf(error) };
  }
  if (!p.deletion) return { ok: false, code: 'REMOVE_FAILED', message: 'Project deletion requires a private lifecycle admission.' };
  try {
    if (!await p.deletion.begin(projectId)) return { ok: false, code: 'REMOVE_FAILED', message: 'Retained project data or current authority prevents deletion.' };
  } catch {
    // fallback: unreachable deletion authority fails closed as REMOVE_FAILED
    return { ok: false, code: 'REMOVE_FAILED', message: 'Project deletion authority is unavailable.' };
  }
  try {
    for (const store of stores) await emptied(store);
  } catch (error) {
    // fallback: partial store deletion failure returns a retryable REMOVE_FAILED result
    return { ok: false, code: 'REMOVE_FAILED', message: `the project's files could not all be removed — try again (${errorTextOf(error)})` };
  }
  await p.registry.remove(projectId);
  return { ok: true };
}
