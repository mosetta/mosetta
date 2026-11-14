// CONNECTING GITHUB as the cabinet project's own code: the person's installations of the platform's
// GitHub app are the registry's (this project's database); the app's keys are this project's secrets.
// The words are in githubLogic.ts; the page /github/<step> (github.component.tsx) walks the steps.
//
// Secrets (scope /cabinet): GITHUB_APP_PRIVATE_KEY (PKCS#8 PEM), GITHUB_APP_CLIENT_SECRET,
// GITHUB_STATE_SECRET (anything long and random); settings GITHUB_APP_ID, GITHUB_APP_SLUG,
// GITHUB_APP_CLIENT_ID, GITHUB_CALLBACK_URL (the callback registered at GitHub —
// https://<cabinet>/__mosetta__/github/callback). Without all of them the platform has no GitHub app.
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
import { SqlGithubInstallations } from '@mosetta/tenancy';
import type { IPerson } from '@mosetta/tenancy';
import { githubDone, githubGo, githubRepositories, githubStatus } from './githubLogic';
import type { IGithubSetup, IGithubWorld } from './githubLogic';
import { githubDoneToken, githubGoToken, githubRepositoriesToken, githubStatusToken } from './githubCommon';
import type { IGithubDone, IGithubGo, IGithubStatus, IRepository, TGithubTo } from './githubCommon';

const personOf = (caller: ICaller | null): IPerson | null => (typeof caller?.id === 'string' && caller.id.length > 0 && typeof caller.via === 'string' && typeof caller.login === 'string' && caller.login.length > 0
  ? { id: caller.id, via: caller.via, login: caller.login }
  : null);

const signedIn = ({ caller }: { readonly caller: ICaller | null }): boolean => personOf(caller) !== null;

/** who asks, for sure — every action here was authorized for a person */
const asked = (caller: ICaller | null): IPerson => {
  const person = personOf(caller);
  if (!person) throw new Error('nobody is signed in');
  return person;
};

const SETUP = ['GITHUB_APP_SLUG', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_CLIENT_ID', 'GITHUB_APP_CLIENT_SECRET', 'GITHUB_CALLBACK_URL', 'GITHUB_STATE_SECRET'] as const;

/** the app as the project's secrets hold it — null unless every part is there */
async function setupOf(secrets: ISecrets): Promise<IGithubSetup | null> {
  const [slug, appId, privateKey, clientId, clientSecret, callback, stateSecret] = (await Promise.all(SETUP.map((name) => secrets.get(name)))).map((value) => value?.trim() ?? '');
  return slug && appId && privateKey && clientId && clientSecret && callback && stateSecret ? { slug, appId, privateKey, clientId, clientSecret, callback, stateSecret } : null;
}

/** the world of these actions: the registry, the app, and the projects' domain — this site's own (`cabinet.<domain>`) */
async function worldOf(db: IDatabase, secrets: ISecrets, request: Request): Promise<IGithubWorld> {
  return {
    installations: new SqlGithubInstallations(db),
    setup: await setupOf(secrets),
    projectsDomain: new URL(request.url).hostname.split('.').slice(1).join('.') || null,
  };
}

@DiServerAction(githubStatusToken, { description: 'Whether the platform has a GitHub app, and how many of its installations are the signed-in person\'s' })
class GithubStatusAction extends ServerAction<{}, IGithubStatus> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{}>) {
    return signedIn(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<IGithubStatus> {
    return githubStatus(await worldOf(this.db, this.secrets, this.request), asked(this.caller));
  }
}

@DiServerAction(githubRepositoriesToken, { description: 'The repositories the signed-in person\'s installations let the platform\'s GitHub app read' })
class GithubRepositoriesAction extends ServerAction<{}, { repositories: IRepository[] }> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{}>) {
    return signedIn(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<{ repositories: IRepository[] }> {
    return { repositories: await githubRepositories(await worldOf(this.db, this.secrets, this.request), asked(this.caller)) };
  }
}

@DiServerAction(githubGoToken, { description: 'Where the signed-in person goes at GitHub next: its authorize page, or its install page' })
class GithubGoAction extends ServerAction<IGithubGo, TGithubTo> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<IGithubGo>) {
    return signedIn(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      step: builder.enum(['connect', 'add', 'setup']),
      back: builder.string().max(2048).nullable(),
      state: builder.string().max(4096).nullable(),
    });
  }

  async action({ input }: IServerActionPayload<IGithubGo>): Promise<TGithubTo> {
    return githubGo(await worldOf(this.db, this.secrets, this.request), asked(this.caller), input);
  }
}

@DiServerAction(githubDoneToken, { description: 'Back from GitHub: the signed-in person\'s installations kept, and where they go back to' })
class GithubDoneAction extends ServerAction<IGithubDone, TGithubTo> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
    @DiInject(REQUEST_TOKEN) private readonly request: Request,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<IGithubDone>) {
    return signedIn(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      code: builder.string().max(512).nullable(),
      state: builder.string().max(4096).nullable(),
      setupAction: builder.string().max(64).nullable(),
    });
  }

  async action({ input }: IServerActionPayload<IGithubDone>): Promise<TGithubTo> {
    return githubDone(await worldOf(this.db, this.secrets, this.request), asked(this.caller), input);
  }
}

export default defineServerSide({ services: [GithubStatusAction, GithubRepositoriesAction, GithubGoAction, GithubDoneAction] });
