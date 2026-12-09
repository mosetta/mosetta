import { SingleDiToken } from '@mosetta/di';
import { ServerActionError } from '../errors';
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
export const PERSONAL_MEMORY_TOKEN = new SingleDiToken<IPersonalMemory>('@mosetta/server-action/personal-memory');

const ALLOWED_STATUSES = new Set([400, 401, 403, 409, 413, 503]);

export class PersonalMemoryError extends ServerActionError {
  override readonly status: number;

  readonly code: string;

  constructor(status: number, code: string) {
    super({
      appErrorType: code,
      message: 'The personal memory request could not be completed',
      status,
      exposure: 'public',
    });
    this.status = status;
    this.code = code;
  }
}

function readErrorCode(payload: unknown): string {
  if (!payload || typeof payload !== 'object' || !('error' in payload)) return 'PERSONAL_MEMORY_UNAVAILABLE';
  const err = (payload as { readonly error?: unknown }).error;
  if (!err || typeof err !== 'object' || !('code' in err)) return 'PERSONAL_MEMORY_UNAVAILABLE';
  const code = (err as { readonly code?: unknown }).code;
  return typeof code === 'string' ? code : 'PERSONAL_MEMORY_UNAVAILABLE';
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
      response = await this.port.fetch(new Request('https://personal-memory.invalid/v1/personal-memory', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command, input, operationId: crypto.randomUUID() }),
      }));
    } catch {
      throw new PersonalMemoryError(503, 'PERSONAL_MEMORY_UNAVAILABLE');
    }
    if (!response.ok) {
      let code = 'PERSONAL_MEMORY_UNAVAILABLE';
      try {
        code = readErrorCode(await response.json());
      } catch {
        // fallback: unreadable error body still surfaces as PERSONAL_MEMORY_UNAVAILABLE without retrying
      }
      throw new PersonalMemoryError(ALLOWED_STATUSES.has(response.status) ? response.status : 503, code);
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
