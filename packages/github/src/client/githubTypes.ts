import type { IGithubApp } from './githubAuth';

export interface IRepository {
  readonly fullName: string;
  readonly installationId: number;
  readonly private: boolean;
  readonly defaultBranch: string;
  readonly description: string | null;
}

export interface IGithubInstallation {
  readonly id: number;
  readonly account: string;
}

export interface IRepositoryTree {
  readonly paths: string[];
  readonly truncated: boolean;
}

export interface IGithubClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
  readonly maxPages?: number;
  readonly now?: () => Date;
}

export interface IInstallationTokenOptions {
  readonly app: IGithubApp;
  readonly installationId: number;
  readonly repository?: string;
}

export interface IUserTokenOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly code: string;
}

export interface IRepositoryFileOptions {
  readonly token: string;
  readonly fullName: string;
  readonly path: string;
}

export type TInstallationTokenArgs = readonly [
  app: IGithubApp,
  installationId: number,
  fetchImpl?: typeof fetch,
  repository?: string,
];

export type TUserTokenArgs = readonly [
  clientId: string,
  clientSecret: string,
  code: string,
  fetchImpl?: typeof fetch,
];

export type TRepositoryFileArgs = readonly [
  token: string,
  fullName: string,
  path: string,
  fetchImpl?: typeof fetch,
];
