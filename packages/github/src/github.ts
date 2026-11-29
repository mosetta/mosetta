export { GithubError } from './errors';
export type { IGithubErrorOptions, TGithubErrorCode } from './errors';

export { GithubAppAuth } from './client/githubAuth';
export type { IGithubApp } from './client/githubAuth';

export { GithubUrlParser } from './client/githubUrls';
export type { IGithubAuthorizeOptions } from './client/githubUrls';

export { GithubClient } from './client/github';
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

export { GITHUB_PREFIX, GithubRouteHandler } from './client/githubApi';
export type { TGithubRouteStep } from './client/githubApi';
