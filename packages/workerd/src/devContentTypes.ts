import type { TContentKind, IContentMutationTarget, IContentReuseInput, TContentCommand } from '@mosetta/content';
import { DEV_SESSION_COOKIE } from '@mosetta/server-action/core';
import type { IContentEnv } from '@mosetta/server/devContent';
import type { DevIconObjects } from './devIconObjects';
import type { DevContentProject } from './devContentProject';

export const DEV_CONTENT_PROFILE = 'managed-local-v1';
export const DEV_CONTENT_BOOTSTRAP_PATH = '/__mosetta__/dev/session';
export const DEV_CONTENT_COOKIE = DEV_SESSION_COOKIE;

export const DEV_CONTENT_ACTIONS = new Set([
  'publishedPrefabs',
  'create',
  'fork',
  'save',
  'discard',
  'publish',
  'delete',
  'move',
]);

export type TDevContentCommand
  = | TContentCommand
    | { readonly action: 'publishedPrefabs'; readonly input: IContentReuseInput };

export type TDevContentMutationAction = 'create' | 'fork' | 'save' | 'discard' | 'publish' | 'delete' | 'move';

export interface IDevContentPrincipal {
  readonly session: string;
  readonly expiresAtMs: number;
  readonly root: string;
}

export interface IDevContentResource extends Omit<IContentMutationTarget, 'accessVersion'> {
  accessVersion: number;
  readonly kind: TContentKind;
  name: string;
  state: 'live' | 'tombstone';
}

export interface IDevContentWrite {
  readonly key: string;
  readonly body: string | null;
}

export interface IDevContentOperation {
  readonly id: string;
  readonly action: string;
  readonly target: IContentMutationTarget;
  state: 'planning' | 'executing' | 'completed' | 'cancelled' | 'uncertain';
  plan?: readonly IDevContentWrite[];
  digest?: string;
  progress: number;
}

export interface IDevContentState {
  readonly v: 1;
  readonly root: string;
  initialized: boolean;
  resources: IDevContentResource[];
  operations: IDevContentOperation[];
  active: string | null;
}

export interface IDevContentPersistence {
  read(): IDevContentState | null;
  write(value: IDevContentState): void;
}

export interface IDevContentStorage {
  readonly env: IContentEnv & { readonly iconObjects?: Pick<DevIconObjects, 'fetch'> };
  readonly check: () => void;
}

export interface IDevContentNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): DevContentProject;
}

export interface IDevContentEnv extends IContentEnv {
  readonly DEV_CONTENT_PROFILE?: string;
  readonly DEV_CONTENT_ROOT?: string;
  readonly DEV_CONTENT_BOOTSTRAP?: string;
  readonly DEV_CONTENT_BOOTSTRAP_EXPIRES?: string;
  readonly DEV_CONTENT_PROJECT?: IDevContentNamespace;
  readonly DEFAULT_PROVIDER_ORIGIN?: string;
  readonly FILES?: { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
}

export interface IDevContentCallbackProps {
  readonly origin: string;
  readonly principal: IDevContentPrincipal;
}

export interface IDevProjectReply {
  readonly status: number;
  readonly body: unknown;
}

export interface IDevManagedReadResult {
  readonly status: number;
  readonly body: string | null;
  readonly etag?: string;
  readonly target?: IContentMutationTarget;
}

export interface IDevManagedListItem {
  readonly Key: string;
  readonly Size: number;
  readonly ETag: string;
  readonly Target: IContentMutationTarget;
}

export interface IDevManagedStoreListItem {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly target: IContentMutationTarget;
}
