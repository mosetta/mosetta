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
  ServerAction,
} from '@mosetta/server-action/server';
import { CALLER_TOKEN } from '@mosetta/server-action/core';
import type { ICaller } from '@mosetta/server-action/core';
import type { IDatabase, IServerActionAccess } from '@mosetta/server-action/server';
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

export default defineServerSide({ services: [MySitesAction] });
