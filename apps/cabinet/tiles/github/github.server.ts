// Typed Root operations own GitHub credentials, verified installations and provider requests.
import { defineServerSide, DiInject, DiServerAction, PLATFORM_TOKEN, PlatformControlError, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema, IPlatformOperations, IServerActionPayload } from '@mosetta/server-action/server';
import { githubDoneToken, githubGoToken, githubRepositoriesToken, githubStatusToken } from './githubCommon';
import type { IGithubDone, IGithubGo, IGithubStatus, IRepository, TGithubTo } from './githubCommon';

const portOf = (port: IPlatformOperations | null): IPlatformOperations => {
  if (!port) throw new PlatformControlError('PLATFORM_UNAVAILABLE');
  return port;
};

/** @action-case cabinet.github.status [auth,validation,happy,error] — Read GitHub app configuration and user installation count */
@DiServerAction(githubStatusToken, { description: 'Whether the platform has a GitHub app, and how many of its installations are the signed-in person\'s' })
class GithubStatusAction extends ServerAction<{}, IGithubStatus> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<IGithubStatus> {
    return portOf(this.platform).githubStatus();
  }
}

/** @action-case cabinet.github.repositories [auth,validation,happy,error] — List repositories readable through user GitHub installations */
@DiServerAction(githubRepositoriesToken, { description: 'The repositories the signed-in person\'s installations let the platform\'s GitHub app read' })
class GithubRepositoriesAction extends ServerAction<{}, { repositories: IRepository[] }> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<{ repositories: IRepository[] }> {
    return { repositories: [...await portOf(this.platform).githubRepositories()] };
  }
}

/** @action-case cabinet.github.go [auth,validation,happy,error] — Build GitHub OAuth authorize or installation redirect URL */
@DiServerAction(githubGoToken, { description: 'Where the signed-in person goes at GitHub next: its authorize page, or its install page' })
class GithubGoAction extends ServerAction<IGithubGo, TGithubTo> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      step: builder.enum(['connect', 'add', 'setup']),
      back: builder.string().max(2048).nullable(),
      state: builder.string().max(4096).nullable(),
    });
  }

  async action({ input }: IServerActionPayload<IGithubGo>): Promise<TGithubTo> {
    return portOf(this.platform).githubGo(input);
  }
}

/** @action-case cabinet.github.done [auth,validation,happy,error] — Complete GitHub OAuth or installation callback and return target */
@DiServerAction(githubDoneToken, { description: 'Back from GitHub: the signed-in person\'s installations kept, and where they go back to' })
class GithubDoneAction extends ServerAction<IGithubDone, TGithubTo> {
  constructor(@DiInject(PLATFORM_TOKEN) private readonly platform: IPlatformOperations | null) {
    super();
  }

  authorize() {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      code: builder.string().max(512).nullable(),
      state: builder.string().max(4096).nullable(),
      setupAction: builder.string().max(64).nullable(),
    });
  }

  async action({ input }: IServerActionPayload<IGithubDone>): Promise<TGithubTo> {
    return portOf(this.platform).githubDone(input);
  }
}

export default defineServerSide({ services: [GithubStatusAction, GithubRepositoriesAction, GithubGoAction, GithubDoneAction] });
