// The cabinet's own server code — the platform as a project of its own (docs: the platform as a
// tenant): what the cabinet's Worker answered itself is asked here of the project's own database,
// as any project on the platform reads a database of its own. The registry — projects, members,
// tokens — is the cabinet project's database since ADR-0087; the first thing read from it here is
// the person's sites. Until the registry has moved in, the table is not there and the block falls
// back to the Worker's answer.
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
import { contentStoreOf, hostOf, platformDistributionsOf, provision, removalStoresOf, removeProject } from '@mosetta/cloudflare/provisioning';
import type { IPlatformDistribution, IProvisioning } from '@mosetta/cloudflare/provisioning';
import type { IProject } from './cabinet';
import { createSiteToken, mySitesToken, removeSiteToken } from './projectsCommon';
import type { TCreateSite, TMySites, TRemoveSite } from './projectsCommon';

/** the address new sites are copied from — no owner removes it */
const TEMPLATE = 'template';

interface IRow {
  readonly id: string;
  readonly subdomain: string;
  readonly namespace: string | null;
  readonly status: IProject['status'];
  readonly mode: IProject['mode'];
  readonly public_origin: string | null;
  readonly icon: string | null;
  readonly disabled_distributions: string | null;
  readonly role: IProject['role'];
}

const SITES_SQL = 'SELECT p.id, p.subdomain, p.namespace, p.status, p.mode, p.public_origin, p.icon, p.disabled_distributions, m.role '
  + 'FROM members m JOIN projects p ON p.id = m.project_id WHERE m.via = ? AND m.login = ? ORDER BY p.created_at DESC, p.subdomain';

const signedIn = (caller: ICaller | null): caller is ICaller & { via: string; login: string } => typeof caller?.via === 'string' && typeof caller.login === 'string' && caller.login.length > 0;

const listOf = (raw: string | null): string[] => {
  try {
    const parsed = JSON.parse(raw ?? '[]') as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

@DiServerAction(mySitesToken, { description: 'The sites of the person signed in, as the platform\'s registry knows them' })
class MySitesAction extends ServerAction<{}, TMySites> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  authorize({ caller }: IServerActionAccess<{}>) {
    return signedIn(caller);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<TMySites> {
    const caller = this.caller;
    if (!signedIn(caller)) return { ok: false, code: 'REGISTRY_FAILED', message: 'nobody is signed in' };
    const started = Date.now();
    let rows: IRow[];
    try {
      ({ results: rows } = await this.db.prepare(SITES_SQL).bind(caller.via.toLowerCase(), caller.login.toLowerCase()).all<IRow>());
    } catch (e) {
      const message = String((e as Error).message ?? e);
      // no database granted, or the registry not moved in yet (no such table): the Worker's list stands in
      return { ok: false, code: /no database here|no such table/i.test(message) ? 'NO_REGISTRY' : 'REGISTRY_FAILED', message };
    }
    // a shared site lives under the domain this one does (`cabinet.<domain>`)
    const domain = new URL(this.request.url).hostname.split('.').slice(1).join('.');
    const sites = rows.map((row): IProject => ({
      id: row.id,
      subdomain: row.subdomain,
      namespace: row.namespace ?? row.subdomain,
      host: `${row.subdomain}.${domain}`,
      status: row.status,
      mode: row.mode,
      role: row.role,
      publicOrigin: row.public_origin,
      icon: row.icon,
      disabledDistributions: listOf(row.disabled_distributions),
      removable: row.role === 'owner' && row.mode === 'shared' && row.subdomain !== TEMPLATE,
      secrets: row.role === 'owner' && row.mode === 'shared',
    }));
    return { ok: true, sites, tookMs: Date.now() - started };
  }
}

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

const personOf = (caller: ICaller | null): IUserRef | null => (signedIn(caller) ? { via: caller.via, login: caller.login } : null);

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
    if (!p) return { ok: false, code: 'NO_PROVISIONING', message: 'the project keeps no PLATFORM_PROVIDERS among its secrets' };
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
    if (!p) return { ok: false, code: 'NO_PROVISIONING', message: 'the project keeps no PLATFORM_PROVIDERS among its secrets' };
    const removed = await removeProject(p, person, input.id, input.confirm);
    return removed.ok ? { ok: true } : { ok: false, code: removed.code, message: removed.message };
  }
}

export default defineServerSide({ services: [MySitesAction, CreateSiteAction, RemoveSiteAction] });
