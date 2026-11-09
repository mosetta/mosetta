// The cabinet's own server code — the platform as a project of its own (docs: the platform as a
// tenant): what the cabinet's Worker answered itself is asked here of the infrastructure with the
// project's own secrets, as any business project on the platform would. The first of it: the
// person's sites, read from the platform's registry (Cloudflare D1, through its HTTP API) with a
// token the project keeps among its secrets.
//
// Secrets: REGISTRY_TOKEN (a Cloudflare API token that reads D1), REGISTRY_ACCOUNT (the account's
// id), REGISTRY_DATABASE (the registry's database id).
import {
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
import type { IServerActionAccess, ISecrets } from '@mosetta/server-action/server';
import type { IProject } from './cabinet';
import { mySitesToken } from './projectsCommon';
import type { TMySites } from './projectsCommon';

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
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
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
    const [token, account, database] = await Promise.all([this.secrets.get('REGISTRY_TOKEN'), this.secrets.get('REGISTRY_ACCOUNT'), this.secrets.get('REGISTRY_DATABASE')]);
    if (!token || !account || !database) return { ok: false, code: 'NO_REGISTRY', message: 'the project keeps no REGISTRY_TOKEN, REGISTRY_ACCOUNT and REGISTRY_DATABASE among its secrets' };
    const started = Date.now();
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/d1/database/${encodeURIComponent(database)}/query`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sql: SITES_SQL, params: [caller.via.toLowerCase(), caller.login.toLowerCase()] }),
    });
    const said = await res.json().catch(() => null) as { success?: boolean; result?: { results?: IRow[] }[]; errors?: { message?: string }[] } | null;
    if (!res.ok || !said?.success) return { ok: false, code: 'REGISTRY_FAILED', message: said?.errors?.[0]?.message ?? `the registry answered ${res.status}` };
    // a shared site lives under the domain this one does (`cabinet.<domain>`)
    const domain = new URL(this.request.url).hostname.split('.').slice(1).join('.');
    const sites = (said.result?.[0]?.results ?? []).map((row): IProject => ({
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

export default defineServerSide({ services: [MySitesAction] });
