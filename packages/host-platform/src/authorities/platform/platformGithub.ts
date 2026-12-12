import { IdentityError } from '@mosetta/identity';
import { GithubClient, GithubError, GithubUrlParser } from '@mosetta/github';
import type { IPlatformGithubDone as IGithubDone, IPlatformGithubGo as IGithubGo, IPlatformGithubStatus as IGithubStatus, IPlatformRepository as IRepository, TPlatformGithubTo as TGithubTo } from '@mosetta/server-action/server';
import { SqlPlatformGithub } from '@mosetta/tenancy';
import type { IGithubInstallations, IPerson, ISqlDatabase } from '@mosetta/tenancy';
import { signSession, verifySession } from '../../tokens/tokens';
import type { PlatformActor } from './platformActor';

/** how long a step may take at GitHub */
export const STATE_TTL_SECONDS = 15 * 60;

/** the platform's GitHub app, as the cabinet's secrets hold it */
export interface IGithubSetup {
  readonly slug: string;
  readonly appId: string;
  /** the app's private key, PKCS#8 PEM — to read repositories */
  readonly privateKey: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** the callback registered at GitHub — where its authorize page comes back to */
  readonly callback: string;
  /** what signs the state that rides along */
  readonly stateSecret: string;
}

export interface IGithubWorld {
  readonly installations: IGithubInstallations;
  /** null — the platform has no GitHub app here */
  readonly setup: IGithubSetup | null;
  /** the domain the projects' sites live under — a site's page is a place to go back to */
  readonly projectsDomain: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => Date;
}

const NO_GITHUB: TGithubTo = { ok: false, code: 'NO_GITHUB', message: 'this platform has no GitHub app' };

const withWord = (back: string, word: string): string => `${back}${back.includes('?') ? '&' : '?'}github=${word}`;

export async function githubStatus(world: IGithubWorld, person: IPerson): Promise<IGithubStatus> {
  return {
    configured: Boolean(world.setup),
    installations: (await world.installations.list(person)).length,
    install: world.setup ? GithubUrlParser.installPage(world.setup.slug) : null,
  };
}

/** the repositories the person's installations let the app read — at most ten installations asked */
export async function githubRepositories(world: IGithubWorld, person: IPerson): Promise<IRepository[]> {
  const { setup } = world;
  if (!setup) return [];
  const own = (await world.installations.list(person)).slice(0, 10);
  const app = { appId: setup.appId, privateKey: setup.privateKey };
  const client = new GithubClient({ fetchImpl: world.fetchImpl });
  const lists = await Promise.all(own.map((i) => client.listInstallationRepositories(app, i.installationId)));
  return lists.flat();
}

/** off to GitHub: its authorize page, or — adding repositories — its install page; the signed state rides along */
export async function githubGo(world: IGithubWorld, person: IPerson, go: IGithubGo): Promise<TGithubTo> {
  const { setup } = world;
  if (!setup) return NO_GITHUB;
  const now = world.now?.() ?? new Date();
  const stateFor = (back: string) => signSession({ sub: person.id, via: person.via, login: person.login, name: back }, setup.stateSecret, now, STATE_TTL_SECONDS);
  if (go.step === 'add') {
    // GitHub keeps the state and hands it to the setup step after
    return { ok: true, to: `${GithubUrlParser.installPage(setup.slug)}?state=${encodeURIComponent(await stateFor(GithubUrlParser.safeReturnPath(go.back, world.projectsDomain)))}` };
  }
  // back from GitHub's own pages: where the state that went there says, when it is this person's
  const carried = go.step === 'setup' ? await verifySession(go.state, setup.stateSecret, now) : null;
  const theirs = carried && carried.sub === person.id ? carried.name ?? null : null;
  const back = GithubUrlParser.safeReturnPath(go.step === 'setup' ? theirs : go.back, world.projectsDomain);
  return { ok: true, to: GithubUrlParser.authorizePage({ clientId: setup.clientId, callback: setup.callback, state: await stateFor(back) }) };
}

/** back from GitHub's authorize page: the person's installations kept, and where they go back to */
export async function githubDone(world: IGithubWorld, person: IPerson, done: IGithubDone): Promise<TGithubTo> {
  const { setup } = world;
  if (!setup) return NO_GITHUB;
  const state = await verifySession(done.state, setup.stateSecret, world.now?.() ?? new Date());
  if (!state || state.sub !== person.id) {
    return { ok: false, code: 'BAD_STATE', message: 'This GitHub connection did not start here. Go back and connect again.' };
  }
  const back = GithubUrlParser.safeReturnPath(state.name, world.projectsDomain);
  if (!done.code) return { ok: true, to: withWord(back, 'declined') };
  let theirs: { id: number; account: string }[];
  try {
    const client = new GithubClient({ fetchImpl: world.fetchImpl });
    theirs = await client.listUserInstallations(await client.exchangeUserToken({ clientId: setup.clientId, clientSecret: setup.clientSecret, code: done.code }));
  } catch (e) {
    if (e instanceof GithubError) return { ok: false, code: 'GITHUB', message: e.message };
    throw e;
  }
  if (!theirs.length) {
    // not installed anywhere yet: on to installing it — and once back from there, nothing means declined
    if (done.setupAction) return { ok: true, to: withWord(back, 'declined') };
    return { ok: true, to: `${GithubUrlParser.installPage(setup.slug)}?state=${encodeURIComponent(done.state ?? '')}` };
  }
  const at = (world.now?.() ?? new Date()).toISOString();
  for (const installation of theirs) await world.installations.add(person, { installationId: installation.id, account: installation.account, createdAt: at });
  return { ok: true, to: withWord(back, 'connected') };
}

/** Root-only facade. Caller kind/person and every provider request come from the bound actor. */
export class PlatformGithub {
  private readonly actor: PlatformActor;

  private readonly database: ISqlDatabase;

  private readonly setup: IGithubSetup | null;

  private readonly projectsDomain: string | null;

  private readonly fetchImpl: typeof fetch;

  constructor(
    ...args: [
      actor: PlatformActor,
      database: ISqlDatabase,
      setup: IGithubSetup | null,
      projectsDomain: string | null,
      fetchImpl?: typeof fetch,
    ]
  ) {
    const [actor, database, setup, projectsDomain, fetchImpl = fetch] = args;
    this.actor = actor;
    this.database = database;
    this.setup = setup;
    this.projectsDomain = projectsDomain;
    this.fetchImpl = fetchImpl;
  }

  private async world(): Promise<{ world: IGithubWorld; person: IPerson }> {
    const identity = await this.actor.identity(true);
    const installations = new SqlPlatformGithub(this.database,
      { proof: identity.proof, sourcePolicy: this.actor.source.seal }, (operation) => this.actor.io(operation, true));
    const same = (person: { readonly id: string }): void => {
      if (person.id !== identity.person.id) throw new IdentityError('FORBIDDEN');
    };
    return { person: identity.person, world: { setup: this.setup, projectsDomain: this.projectsDomain,
      installations: {
        list: (person) => {
          same(person); return installations.list();
        },
        add: (person, installation) => {
          same(person); return installations.add(installation);
        },
      },
      // This is the final physical fetch, after app JWT signing or user-code preparation.
      fetchImpl: (input, init) => this.actor.io(() => this.fetchImpl(input, init), true),
    } };
  }

  async status(): Promise<IGithubStatus> {
    const { world, person } = await this.world(); return githubStatus(world, person);
  }

  async repositories(): Promise<readonly IRepository[]> {
    const { world, person } = await this.world(); return githubRepositories(world, person);
  }

  async go(input: IGithubGo): Promise<TGithubTo> {
    const { world, person } = await this.world(); return githubGo(world, person, input);
  }

  async done(input: IGithubDone): Promise<TGithubTo> {
    const { world, person } = await this.world(); return githubDone(world, person, input);
  }
}
