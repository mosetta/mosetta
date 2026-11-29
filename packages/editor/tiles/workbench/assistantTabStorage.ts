// SessionStorage persistence and task-title helpers for the workbench assistant tab.
import { EMPTY_CHAT } from './assistantChat';
import type { IChatState } from './assistantChat';

const storageKey = (): string => `mosetta-assistant:${window.location.host}`;

/** Persists the active assistant conversation in sessionStorage for the current browser tab. */
export class AssistantTabStorage {
  static newConversationId(): string {
    return typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  static taskTitleOf(from: string | null): string {
    if (!from) return 'Building your site from your answers';
    try {
      return `Moving ${new URL(from).host.replace(/^www\./, '')} in`;
    } catch {
      // fallback: unparseable source URL displays as provided
      return `Moving ${from} in`;
    }
  }

  static read(): IChatState {
    try {
      const raw = window.sessionStorage.getItem(storageKey());
      const held = raw ? (JSON.parse(raw) as Partial<IChatState>) : null;
      if (held && Array.isArray(held.items) && Array.isArray(held.history)) {
        return {
          items: held.items,
          history: held.history,
          cost: Number(held.cost) || 0,
          ...(typeof held.id === 'string' ? { id: held.id } : {}),
        };
      }
    } catch {
      // fallback: denied or corrupt sessionStorage starts with an empty chat
    }
    return EMPTY_CHAT;
  }

  static write(state: IChatState): void {
    try {
      window.sessionStorage.setItem(storageKey(), JSON.stringify(state));
    } catch {
      // safe: storage quota exceeded or denied; conversation stays in memory for this page
    }
  }
}
