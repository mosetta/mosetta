export { GithubError } from './errors';
export type { IGithubErrorOptions, TGithubErrorCode } from './errors';

export { GithubAppAuth, appJwt } from './client/githubAuth';
export type { IGithubApp } from './client/githubAuth';

export {
  GithubUrlParser,
  authorizePage,
  backOf,
  installPage,
} from './client/githubUrls';
export type { IGithubAuthorizeOptions } from './client/githubUrls';

export {
  GithubClient,
  installationRepositories,
  installationToken,
  repositoryFile,
  repositoryTree,
  userInstallations,
  userToken,
} from './client/github';
export type {
  IGithubClientOptions,
  IGithubInstallation,
  IInstallationTokenOptions,
  IRepository,
  IRepositoryFileOptions,
  IRepositoryTree,
  IUserTokenOptions,
  TInstallationTokenArgs,
  TRepositoryFileArgs,
  TUserTokenArgs,
} from './client/githubTypes';

export { GITHUB_PREFIX, GithubRouteHandler, handleGithub } from './client/githubApi';
export type { TGithubRouteStep } from './client/githubApi';
