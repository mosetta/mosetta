import { SingleDiToken } from '@mosetta/di';
import type { TContentKind, TPrefabType } from './model';

export interface IContentMutationTarget { readonly resourceId: string; readonly incarnation: string; readonly accessVersion: number }
export type TContentMutationResult<T extends object = object> = ({ readonly ok: true } & T)
  | { readonly ok: false; readonly code: 'INVALID_INPUT' | 'NOT_FOUND' | 'CONFLICT' | 'LOCKED' | 'ALREADY_EXISTS' | 'NO_DRAFT' | 'NO_REVISION' | 'TOO_LARGE' }
  | { readonly ok: false; readonly code: 'PUBLISH_VALIDATION'; readonly issues?: readonly string[] };
export interface IContentMutationPort {
  create(input: { readonly kind: TContentKind; readonly name: string; readonly scopeId: string; readonly document: unknown; readonly type?: TPrefabType; readonly preset?: boolean }): Promise<TContentMutationResult<{ target: IContentMutationTarget; draftId: string; started?: 'pagePreset' | 'home' }>>;
  fork(input: { readonly target: IContentMutationTarget; readonly source: { readonly document: unknown } | { readonly revision?: number } }): Promise<TContentMutationResult<{ draftId: string }>>;
  save(input: { readonly target: IContentMutationTarget; readonly draftId: string; readonly document: unknown; readonly replacement?: boolean }): Promise<TContentMutationResult>;
  discard(input: { readonly target: IContentMutationTarget; readonly draftId: string }): Promise<TContentMutationResult>;
  publish(input: { readonly target: IContentMutationTarget; readonly draftId: string; readonly title?: string }): Promise<TContentMutationResult<{ live: number }>>;
  delete(input: { readonly target: IContentMutationTarget }): Promise<TContentMutationResult>;
  move(input: { readonly target: IContentMutationTarget; readonly scopeId: string; readonly name?: string }): Promise<TContentMutationResult<{ target: IContentMutationTarget }>>;
}
/** A typed invocation binding only. It never grants a raw content transport or a registry. */
export const CONTENT_MUTATIONS_TOKEN = new SingleDiToken<IContentMutationPort>('@mosetta/content/mutations');
