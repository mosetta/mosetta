import { SingleDiToken } from '@mosetta/di';
import type { ICallerFetch } from './callerFetch';

export interface IPersonalConversationHead { readonly id: string; readonly title: string; readonly updatedAt: string }
export interface IPersonalConversationState { readonly items: readonly unknown[]; readonly history: readonly unknown[] }
export interface IPersonalConversation extends IPersonalConversationHead { readonly state: IPersonalConversationState }
export type TPersonalConversationKept = { readonly ok: true; readonly conversations: readonly IPersonalConversationHead[] }
  | { readonly ok: false; readonly code: 'TOO_LARGE' | 'NOT_WRITTEN'; readonly message: string };
export interface IPersonalWaitingTask { readonly task: string; readonly from: string | null }
export interface IPersonalMemory {
  readonly available: boolean;
  listConversations(): Promise<readonly IPersonalConversationHead[]>;
  readConversation(id: string): Promise<IPersonalConversation | null>;
  keepConversation(id: string, title: string, state: IPersonalConversationState): Promise<TPersonalConversationKept>;
  removeConversation(id: string): Promise<readonly IPersonalConversationHead[]>;
  takeTask(): Promise<IPersonalWaitingTask | null>;
}
export const PERSONAL_MEMORY_TOKEN = new SingleDiToken<IPersonalMemory>('PERSONAL_MEMORY_TOKEN');

export class PersonalMemoryError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super('The personal memory request could not be completed');
  }
}

/** No URL, person, folder or credential selector; one transport attempt per operation. */
export class PersonalMemoryClient implements IPersonalMemory {
  constructor(private readonly port: ICallerFetch | null) {}

  get available(): boolean {
    return this.port !== null;
  }

  private async call<T>(command: string, input: object): Promise<T> {
    if (!this.port) throw new PersonalMemoryError(503, 'PERSONAL_MEMORY_UNAVAILABLE');
    let response: Response;
    try {
      response = await this.port.fetch(new Request('https://personal-memory.invalid/v1/personal-memory', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command, input, operationId: crypto.randomUUID() }) }));
    } catch {
      throw new PersonalMemoryError(503, 'PERSONAL_MEMORY_UNAVAILABLE');
    }
    if (!response.ok) {
      let code = 'PERSONAL_MEMORY_UNAVAILABLE';
      try {
        const error: unknown = await response.json(); if (error && typeof error === 'object' && 'error' in error && error.error && typeof error.error === 'object' && 'code' in error.error && typeof error.error.code === 'string') code = error.error.code;
      } catch { /* No retry of an unknown committed write. */ }
      throw new PersonalMemoryError([400, 401, 403, 409, 413, 503].includes(response.status) ? response.status : 503, code);
    }
    try {
      return await response.json() as T;
    } catch {
      throw new PersonalMemoryError(503, 'PERSONAL_MEMORY_UNAVAILABLE');
    }
  }

  listConversations(): Promise<readonly IPersonalConversationHead[]> {
    return this.call('list', {});
  }

  readConversation(id: string): Promise<IPersonalConversation | null> {
    return this.call('read', { id });
  }

  keepConversation(id: string, title: string, state: IPersonalConversationState): Promise<TPersonalConversationKept> {
    return this.call('keep', { id, title, state });
  }

  removeConversation(id: string): Promise<readonly IPersonalConversationHead[]> {
    return this.call('remove', { id });
  }

  takeTask(): Promise<IPersonalWaitingTask | null> {
    return this.call('take', {});
  }
}
