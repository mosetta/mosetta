// The cabinet's own server code — the platform as a project of its own (docs: the platform as a
// tenant): what the cabinet's Worker answered itself is asked here of the project's own database,
// as any project on the platform reads a database of its own. The registry — projects, members,
// tokens — is the cabinet project's database since ADR-0087: the person's account is read from it,
// and their sites are made and removed in it.
import {
  DATABASE_TOKEN,
  defineServerSide,
  DiInject,
  DiServerAction,
  ICreateSchema,
  REQUEST_TOKEN,
  SECRETS_TOKEN,
  ServerAction,
} from '@mosetta/server-action/server';
import { CALLER_TOKEN } from '@mosetta/server-action/core';
import type { ICaller } from '@mosetta/server-action/core';
import type { IDatabase, ISecrets, IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { SqlRegistry } from '@mosetta/tenancy';
import type { IUserRef } from '@mosetta/tenancy';
import { parseStoreConnectors, publicBaseOf } from '@mosetta/stores';
import { accountOf, contentStoreOf, hostOf, platformDistributionsOf, provision, removalStoresOf, removeProject } from '@mosetta/cloudflare/provisioning';
import type { IPlatformDistribution, IProvisioning } from '@mosetta/cloudflare/provisioning';
import type { IAccount } from './cabinet';
import { createSiteToken, myAccountToken, removeSiteToken } from './projectsCommon';
import type { TCreateSite, TMyAccount, TRemoveSite } from './projectsCommon';

const signedIn = (caller: ICaller | null): caller is ICaller & { via: string; login: string } => typeof caller?.via === 'string' && typeof caller.login === 'string' && caller.login.length > 0;

const personOf = (caller: ICaller | null): IUserRef | null => (signedIn(caller) ? { via: caller.via, login: caller.login } : null);

// MAKING AND REMOVING A SITE, as the cabinet project's own code: the record in the registry (this
// project's database) and the template's content copied into the new project's folder — with the
// platform's store template from this project's secrets, as any business project on the platform
// reaches a bucket of its own. The words are the same the Worker spoke (provisioning.ts).
//
// Secrets (scope /cabinet/projects): PLATFORM_PROVIDERS — the store template (JSON, the placeholders
// `{contentPrefix}`, `{projectId}`, `{palette}`); settings: TEMPLATE_PROJECT (default `template`),
// NEWCOMER_PROJECT_LIMIT (default none — by invitation).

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

/** the provisioning over this project's database and the template in its secrets; null — the template is not set */
async function provisioningOf(db: IDatabase, secrets: ISecrets, request: Request): Promise<IProvisioning | null> {
  const [raw, templateProject, newcomer] = await Promise.all([secrets.get('PLATFORM_PROVIDERS'), secrets.get('TEMPLATE_PROJECT'), secrets.get('NEWCOMER_PROJECT_LIMIT')]);
  if (!raw) return null;
  const template = JSON.parse(raw) as unknown;
  if (!Array.isArray(template) || !template.length) throw new Error('PLATFORM_PROVIDERS holds no store entry');
  const codeBase = publicBaseOf(parseStoreConnectors(template));
  const limit = Number(newcomer);
  return {
    registry: new SqlRegistry(db),
    contentOf: (project) => contentStoreOf(template, project),
    removalOf: (project) => removalStoresOf(template, project),
    templateSubdomain: (templateProject ?? '').trim().toLowerCase() || 'template',
    // a shared site lives under the domain this one does (`cabinet.<domain>`)
    projectsDomain: new URL(request.url).hostname.split('.').slice(1).join('.'),
    platformDomain: null,
    ...(codeBase ? { distributions: distributionsAt(codeBase.endsWith('/') ? codeBase : `${codeBase}/`) } : {}),
    ...(Number.isFinite(limit) && limit > 0 ? { newcomerLimit: limit } : {}),
  };
}

/** the provisioning, or why there is none — every action of this module starts from it */
const NO_PROVISIONING = 'the project keeps no PLATFORM_PROVIDERS among its secrets';

@DiServerAction(myAccountToken, { description: 'The account of the person signed in: their sites, how many they may make, the platform\'s palettes' })
class MyAccountAction extends ServerAction<{}, TMyAccount> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  // anybody may ask: nobody signed in is told so, and the page offers the sign-in
  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<TMyAccount> {
    const person = personOf(this.caller);
    if (!person) return { ok: false, code: 'SIGN_IN_REQUIRED', message: 'nobody is signed in' };
    const p = await provisioningOf(this.db, this.secrets, this.request);
    if (!p) return { ok: false, code: 'NO_PROVISIONING', message: NO_PROVISIONING };
    try {
      const summary = await accountOf(p, person);
      // the platform keeps secrets: a shared site's owner sets them (the host of the site seals them)
      const account: IAccount = { ...summary, projects: summary.projects.map((site) => ({ ...site, secrets: site.role === 'owner' && site.mode === 'shared' })) };
      return { ok: true, account };
    } catch (e) {
      return { ok: false, code: 'REGISTRY_FAILED', message: String((e as Error).message ?? e).slice(0, 300) };
    }
  }
}

@DiServerAction(createSiteToken, { description: 'A new site of the signed-in person: its record and the template\'s content, under the address asked' })
class CreateSiteAction extends ServerAction<{ subdomain: string }, TCreateSite> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  authorize({ caller }: IServerActionAccess<{ subdomain: string }>) {
    return signedIn(caller);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ subdomain: builder.string().min(1).max(64) });
  }

  async action({ input }: IServerActionPayload<{ subdomain: string }>): Promise<TCreateSite> {
    const person = personOf(this.caller);
    if (!person) return { ok: false, code: 'SIGN_IN_REQUIRED', message: 'nobody is signed in' };
    const p = await provisioningOf(this.db, this.secrets, this.request);
    if (!p) return { ok: false, code: 'NO_PROVISIONING', message: NO_PROVISIONING };
    const made = await provision(p, person, input.subdomain);
    if (!made.ok) return { ok: false, code: made.code, message: made.message };
    return { ok: true, id: made.project.id, subdomain: made.project.subdomain, host: hostOf(made.project, p) };
  }
}

@DiServerAction(removeSiteToken, { description: 'Removes a site of the signed-in person — its owner types its address again to say they mean it' })
class RemoveSiteAction extends ServerAction<{ id: string; confirm: string }, TRemoveSite> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  authorize({ caller }: IServerActionAccess<{ id: string; confirm: string }>) {
    return signedIn(caller);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string().min(1).max(64), confirm: builder.string().max(64) });
  }

  async action({ input }: IServerActionPayload<{ id: string; confirm: string }>): Promise<TRemoveSite> {
    const person = personOf(this.caller);
    if (!person) return { ok: false, code: 'SIGN_IN_REQUIRED', message: 'nobody is signed in' };
    const p = await provisioningOf(this.db, this.secrets, this.request);
    if (!p) return { ok: false, code: 'NO_PROVISIONING', message: NO_PROVISIONING };
    const removed = await removeProject(p, person, input.id, input.confirm);
    return removed.ok ? { ok: true } : { ok: false, code: removed.code, message: removed.message };
  }
}

export default defineServerSide({ services: [MyAccountAction, CreateSiteAction, RemoveSiteAction] });
