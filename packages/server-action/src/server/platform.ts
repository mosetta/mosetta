import { SingleDiToken } from '@mosetta/di';
import { ServerActionError } from '../errors';
import type { ICallerFetch } from '../core/callerFetch';
import type { TPlatformStartCommand, TPlatformStartInput } from './platformStart';

export const PLATFORM_CONTROL_ORIGIN = 'https://platform.internal';
export const PLATFORM_BINDING = 'PLATFORM';

export interface IPlatformProject {
  readonly id: string;
  readonly subdomain: string;
  readonly namespace: string;
  readonly host: string;
  readonly status: 'provisioning' | 'active' | 'suspended' | 'deleting';
  readonly mode: 'shared' | 'dedicated';
  readonly roles: readonly string[];
  readonly publicOrigin: string | null;
  readonly icon: string | null;
  readonly disabledDistributions: readonly string[];
  readonly removable: boolean;
  readonly secrets: boolean;
}
export interface IPlatformAccount {
  readonly id: string;
  readonly login: string;
  readonly limit: number;
  readonly owned: number;
  readonly projectsDomain: string;
  readonly projects: readonly IPlatformProject[];
  readonly distributions: readonly { readonly namespace: string; readonly title: string; readonly base: boolean;
    readonly description?: string; readonly iconUrl?: string; readonly coverUrl?: string; readonly source?: string }[];
}
export interface IPlatformSite { readonly id: string; readonly subdomain: string; readonly host: string }
export interface IPlatformGithubStatus {
  readonly configured: boolean;
  readonly installations: number;
  readonly install: string | null;
}
export interface IPlatformRepository {
  readonly defaultBranch: string;
  readonly fullName: string;
  readonly installationId: number;
  readonly private: boolean;
  readonly description: string | null;
}
export interface IPlatformGithubGo {
  readonly step: 'connect' | 'add' | 'setup';
  readonly back: string | null;
  readonly state: string | null;
}
export interface IPlatformGithubDone {
  readonly code: string | null;
  readonly state: string | null;
  readonly setupAction: string | null;
}
export type TPlatformGithubTo = { readonly ok: true; readonly to: string }
  | { readonly ok: false; readonly code: string; readonly message: string };
export interface IPlatformMoveIn { readonly id: string; readonly host: string; readonly workbench: string; readonly onboarding: boolean }
export interface IPlatformSiteIcon {
  readonly projectId: string;
  readonly svg?: string;
  readonly picture?: { readonly type: string; readonly base64: string };
  readonly url?: string;
  readonly draw?: boolean;
  readonly remove?: boolean;
  readonly about?: string;
  readonly colors?: readonly string[];
}
export interface IPlatformOperations {
  account(): Promise<IPlatformAccount>;
  siteIcon(input: IPlatformSiteIcon): Promise<{ readonly icon: string | null }>;
  create(requestId: string, subdomain: string): Promise<IPlatformSite>;
  moveIn(requestId: string, subdomain: string, onboarding: Readonly<Record<string, unknown>>): Promise<IPlatformMoveIn>;
  remove(id: string, confirm: string): Promise<void>;
  start<K extends TPlatformStartCommand>(command: K, input: TPlatformStartInput<K>): Promise<unknown>;
  githubStatus(): Promise<IPlatformGithubStatus>;
  githubRepositories(): Promise<readonly IPlatformRepository[]>;
  githubGo(input: IPlatformGithubGo): Promise<TPlatformGithubTo>;
  githubDone(input: IPlatformGithubDone): Promise<TPlatformGithubTo>;
}
export const PLATFORM_TOKEN = new SingleDiToken<IPlatformOperations | null>('@mosetta/server-action/platform');

export class PlatformControlError extends ServerActionError {
  readonly code: string;

  constructor(code: string) {
    super({
      appErrorType: code,
      message: 'The private platform operation was refused.',
      status: 502,
      exposure: 'public',
    });
    this.code = code;
  }
}

/** Typed client only. Authority belongs to the host's private native Fetcher, never this code. */
export class PlatformOperations implements IPlatformOperations {
  readonly #port: ICallerFetch;

  constructor(port: ICallerFetch) {
    this.#port = port;
  }

  async #call<T>(operation: string, input: object): Promise<T> {
    const response = await this.#port.fetch(new Request(PLATFORM_CONTROL_ORIGIN + '/' + operation, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), redirect: 'manual',
    }));
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: { code?: unknown } } | null;
      throw new PlatformControlError(typeof body?.error?.code === 'string' ? body.error.code : 'PLATFORM_UNAVAILABLE');
    }
    return await response.json() as T;
  }

  siteIcon(input: IPlatformSiteIcon): Promise<{ readonly icon: string | null }> {
    return this.#call('site-icon', input);
  }

  account(): Promise<IPlatformAccount> {
    return this.#call('account', {});
  }

  create(requestId: string, subdomain: string): Promise<IPlatformSite> {
    return this.#call('create', { requestId, subdomain });
  }

  start<K extends TPlatformStartCommand>(command: K, input: TPlatformStartInput<K>): Promise<unknown> {
    return this.#call('start/' + command, input);
  }

  githubStatus(): Promise<IPlatformGithubStatus> {
    return this.#call('github/status', {});
  }

  githubRepositories(): Promise<readonly IPlatformRepository[]> {
    return this.#call('github/repositories', {});
  }

  githubGo(input: IPlatformGithubGo): Promise<TPlatformGithubTo> {
    return this.#call('github/go', input);
  }

  githubDone(input: IPlatformGithubDone): Promise<TPlatformGithubTo> {
    return this.#call('github/done', input);
  }

  moveIn(requestId: string, subdomain: string, onboarding: Readonly<Record<string, unknown>>): Promise<IPlatformMoveIn> {
    return this.#call('move-in', { requestId, subdomain, onboarding });
  }

  async remove(id: string, confirm: string): Promise<void> {
    await this.#call('remove', { id, confirm });
  }
}

export function platformOf(port: ICallerFetch | null | undefined): IPlatformOperations | null {
  return port ? new PlatformOperations(port) : null;
}
