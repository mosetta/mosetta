// CONNECTING GITHUB, the words without the actions around them (github.server.ts holds those): the
// platform's GitHub app known to a person — its authorize page (at once, for somebody who allowed it
// before), its install page when they have no installation yet — and the installations GitHub lists
// for them kept, asked with their own token (an installation id in an address proves nothing). The
// state that rides to GitHub and back is signed and names the person and where they go back to; it is
// taken back only by the same person, so nobody's GitHub ends up under somebody else's account.
import { GithubClient, GithubError, GithubUrlParser } from '@mosetta/github';
import { signSession, verifySession } from '@mosetta/host-platform/tokens';
import type { IGithubInstallations, IPerson } from '@mosetta/tenancy';
import type { IGithubDone, IGithubGo, IGithubStatus, IRepository, TGithubTo } from './githubCommon';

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
    return { ok: false, code: 'BAD_STATE', message: 'this GitHub connection did not start here — connect again' };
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
