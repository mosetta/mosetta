// Server actions for session-bound personal memory (conversations and waiting onboarding tasks).
import { DiInject, DiServerAction, ICreateSchema, ServerAction } from '@mosetta/server-action/server';
import { PERSONAL_MEMORY_TOKEN } from '@mosetta/server-action/core';
import type { IPersonalMemory } from '@mosetta/server-action/core';
import type { IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { personalMemoryAccess } from './personalAccess';
import { CONVERSATION_ID_RE, CONVERSATION_MAX } from './memoryLogic';
import {
  keepConversationToken,
  listConversationsToken,
  readConversationToken,
  removeConversationToken,
  takeTaskToken,
} from './memoryCommon';
import type { IConversationHead, IConversationState, IKeptConversation, IWaitingTask, TKept } from './memoryCommon';

abstract class PersonalMemoryAction<TInput, TOutput> extends ServerAction<TInput, TOutput> {
  constructor(protected readonly memory: IPersonalMemory) {
    super();
  }

  authorize(access: IServerActionAccess<TInput>): boolean {
    return this.memory.available && personalMemoryAccess(access);
  }
}

/** @action-case editor.memory.personal.list-conversations [auth,validation,happy,error] — List personal assistant conversations newest first */
@DiServerAction(listConversationsToken, { description: 'The person\'s conversations with the assistant on this site, the newest first', readOnly: true, capabilities: [] })
class ListConversationsAction extends PersonalMemoryAction<{}, { conversations: readonly IConversationHead[] }> {
  constructor(@DiInject(PERSONAL_MEMORY_TOKEN) memory: IPersonalMemory) {
    super(memory);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<{ conversations: readonly IConversationHead[] }> {
    return { conversations: await this.memory.listConversations() };
  }
}

/** @action-case editor.memory.personal.read-conversation [auth,validation,happy,error] — Read a single kept personal conversation by ID */
@DiServerAction(readConversationToken, { description: 'One of the person\'s conversations, as the workbench kept it', readOnly: true, capabilities: [] })
class ReadConversationAction extends PersonalMemoryAction<{ id: string }, { conversation: IKeptConversation | null }> {
  constructor(@DiInject(PERSONAL_MEMORY_TOKEN) memory: IPersonalMemory) {
    super(memory);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string().regex(CONVERSATION_ID_RE) });
  }

  async action({ input }: IServerActionPayload<{ id: string }>): Promise<{ conversation: IKeptConversation | null }> {
    return { conversation: await this.memory.readConversation(input.id) };
  }
}

/** @action-case editor.memory.personal.keep-conversation [auth,validation,happy,error] — Save personal conversation state within size budget */
@DiServerAction(keepConversationToken, { description: 'The person\'s conversation kept as the workbench holds it — the oldest go past fifty', capabilities: [] })
class KeepConversationAction extends PersonalMemoryAction<{ id: string; title: string; state: IConversationState }, TKept> {
  constructor(@DiInject(PERSONAL_MEMORY_TOKEN) memory: IPersonalMemory) {
    super(memory);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      id: builder.string().regex(CONVERSATION_ID_RE),
      title: builder.string().max(1000),
      state: builder.object({ items: builder.array(builder.unknown()).max(10_000), history: builder.array(builder.unknown()).max(10_000) }).passthrough(),
    });
  }

  async action({ input }: IServerActionPayload<{ id: string; title: string; state: IConversationState }>): Promise<TKept> {
    if (JSON.stringify(input.state).length > CONVERSATION_MAX) {
      return { ok: false, code: 'TOO_LARGE', message: 'the conversation is too long to keep — start a new one' };
    }
    return this.memory.keepConversation(input.id, input.title, input.state);
  }
}

/** @action-case editor.memory.personal.remove-conversation [auth,validation,happy,error] — Remove a kept personal conversation by ID */
@DiServerAction(removeConversationToken, { description: 'One of the person\'s conversations removed', capabilities: [] })
class RemoveConversationAction extends PersonalMemoryAction<{ id: string }, { conversations: readonly IConversationHead[] }> {
  constructor(@DiInject(PERSONAL_MEMORY_TOKEN) memory: IPersonalMemory) {
    super(memory);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string().regex(CONVERSATION_ID_RE) });
  }

  async action({ input }: IServerActionPayload<{ id: string }>): Promise<{ conversations: readonly IConversationHead[] }> {
    return { conversations: await this.memory.removeConversation(input.id) };
  }
}

/** @action-case editor.memory.personal.take-task [auth,validation,happy,error] — Claim a waiting onboarding task once for the caller */
@DiServerAction(takeTaskToken, { description: 'The task left on the site for the assistant of the person who asks, handed over — once', capabilities: [] })
class TakeTaskAction extends PersonalMemoryAction<{}, { task: IWaitingTask | null }> {
  constructor(@DiInject(PERSONAL_MEMORY_TOKEN) memory: IPersonalMemory) {
    super(memory);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<{ task: IWaitingTask | null }> {
    return { task: await this.memory.takeTask() };
  }
}

export const PERSONAL_MEMORY_ACTIONS = [
  ListConversationsAction,
  ReadConversationAction,
  KeepConversationAction,
  RemoveConversationAction,
  TakeTaskAction,
] as const;
