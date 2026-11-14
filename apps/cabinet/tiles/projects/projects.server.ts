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
import type { IPerson } from '@mosetta/tenancy';
import { accountOf, hostOf, provision, removeProject } from '@mosetta/cloudflare/provisioning';
import { NO_PROVISIONING, provisioningOf } from './platformProvisioning';
import type { IAccount } from './cabinet';
import { createSiteToken, myAccountToken, removeSiteToken } from './projectsCommon';
import type { TCreateSite, TMyAccount, TRemoveSite } from './projectsCommon';

const signedIn = (caller: ICaller | null): caller is ICaller & { id: string; via: string; login: string } => typeof caller?.id === 'string' && caller.id.length > 0 && typeof caller.via === 'string' && typeof caller.login === 'string' && caller.login.length > 0;

const personOf = (caller: ICaller | null): IPerson | null => (signedIn(caller) ? { id: caller.id, via: caller.via, login: caller.login } : null);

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
    const p = (await provisioningOf(this.db, this.secrets, this.request))?.p ?? null;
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

// MAKING AND REMOVING A SITE, as the cabinet project's own code: the record in the registry (this
// project's database) and the template's content copied into the new project's folder — with the
// platform's store template from this project's secrets (platformProvisioning.ts), as any business
// project on the platform reaches a bucket of its own. The words are the same the Worker spoke
// (provisioning.ts).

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
    const p = (await provisioningOf(this.db, this.secrets, this.request))?.p ?? null;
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
    const p = (await provisioningOf(this.db, this.secrets, this.request))?.p ?? null;
    if (!p) return { ok: false, code: 'NO_PROVISIONING', message: NO_PROVISIONING };
    const removed = await removeProject(p, person, input.id, input.confirm);
    return removed.ok ? { ok: true } : { ok: false, code: removed.code, message: removed.message };
  }
}

export default defineServerSide({ services: [MyAccountAction, CreateSiteAction, RemoveSiteAction] });
