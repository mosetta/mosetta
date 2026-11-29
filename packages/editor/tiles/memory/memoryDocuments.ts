// Document-backed site memory: notes, assistant tasks, and per-person conversations over JSON documents.
import type {
  IConversationHead,
  IConversationState,
  IKeptConversation,
  INotes,
  IPersonRef,
  IWaitingTask,
  TKept,
  TNotesWrite,
} from './memoryCommon';

/** What memory needs of the site's content: JSON documents by path. */
export interface IMemoryDocuments {
  read(path: string): Promise<unknown>;
  write(path: string, json: unknown): Promise<void>;
  delete(path: string): Promise<void>;
}

/** What an assistant asks of the notes: exact replacements, appended lines, or full replacement at a revision. */
export interface INotesEdit {
  readonly edits?: readonly { readonly old: string; readonly new: string }[];
  readonly append?: string;
  readonly text?: string;
  readonly rev?: number;
}

export interface IWriteNotesOptions {
  readonly documents: IMemoryDocuments;
  readonly text: string;
  readonly by: string;
  readonly rev: number;
  readonly now?: Date;
}

export interface IKeepConversationOptions {
  readonly documents: IMemoryDocuments;
  readonly person: IPersonRef;
  readonly id: string;
  readonly title: string;
  readonly state: IConversationState;
  readonly now?: Date;
}

export const NOTES_KEY = 'notes.json';
/** Maximum length of project notes in characters. */
export const NOTES_MAX = 8_000;
/** Where a waiting onboarding task is stored once for the workbench assistant. */
export const TASK_KEY = 'task.json';
/** Maximum conversations retained per person on a site before the oldest are removed. */
export const CONVERSATIONS_KEPT = 50;
/** Maximum serialized conversation size in bytes/characters. */
export const CONVERSATION_MAX = 4 * 1024 * 1024;
export const CONVERSATION_ID_RE = /^[a-z0-9-]{8,64}$/;

const NONE_NOTES: INotes = { text: '', rev: 0, at: null, by: null };
const TITLE_MAX = 120;

/** Reads, writes, and applies targeted edits to project notes stored as a JSON document. */
export class MemoryNotes {
  static normalize(text: string): string {
    return text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();
  }

  static async read(documents: IMemoryDocuments): Promise<INotes> {
    const held = await documents.read(NOTES_KEY).catch(() => null) as Partial<INotes> | null;
    return typeof held?.text === 'string' && Number.isSafeInteger(held.rev)
      ? { text: held.text, rev: Number(held.rev), at: typeof held.at === 'string' ? held.at : null, by: typeof held.by === 'string' ? held.by : null }
      : NONE_NOTES;
  }

  /** Writes notes over `rev`, refusing when size exceeds limit or another write won. */
  static async write(options: IWriteNotesOptions): Promise<TNotesWrite> {
    const { documents, text, by, rev, now = new Date() } = options;
    const held = await MemoryNotes.read(documents);
    const next = MemoryNotes.normalize(text);
    if (next.length > NOTES_MAX) {
      return { ok: false, code: 'TOO_LONG', message: `the notes hold at most ${NOTES_MAX} characters (these are ${next.length}) — keep what matters`, notes: held };
    }
    if (held.rev !== rev) return { ok: false, code: 'CONFLICT', message: 'the notes were written meanwhile — read them again', notes: held };
    const notes: INotes = { text: next, rev: held.rev + 1, at: now.toISOString(), by };
    try {
      await documents.write(NOTES_KEY, notes);
    } catch {
      // fallback: return an explicit NOT_WRITTEN domain refusal with the last known revision
      return { ok: false, code: 'NOT_WRITTEN', message: 'the notes could not be written — try again', notes: held };
    }
    return { ok: true, notes };
  }

  /** Applies exact replacements, append, or whole replacement to `held` notes. */
  static edit(held: INotes, asked: INotesEdit): { text: string } | { refused: string } {
    const edits = asked.edits ?? [];
    const append = asked.append?.trim() ?? '';
    const whole = asked.text ?? null;
    const invalid = MemoryNotes.validateEditShape(held, asked, { edits, append, whole });
    if (invalid) return { refused: invalid };
    const applied = MemoryNotes.applyEdits(whole ?? held.text, edits);
    if ('refused' in applied) return applied;
    const text = append ? (applied.text.trim() ? `${applied.text.trimEnd()}\n${append}` : append) : applied.text;
    return { text };
  }

  private static validateEditShape(
    held: INotes,
    asked: INotesEdit,
    parts: { readonly edits: readonly { readonly old: string; readonly new: string }[]; readonly append: string; readonly whole: string | null },
  ): string | null {
    if (parts.whole === null && !parts.edits.length && !parts.append) return 'give edits, append or text';
    if (parts.whole !== null && (parts.edits.length || parts.append)) return 'text replaces the whole notes: give it alone';
    if (parts.whole !== null && asked.rev !== undefined && asked.rev !== held.rev) {
      return `the notes changed since rev ${asked.rev} (now ${held.rev}) — read them again`;
    }
    return null;
  }

  private static applyEdits(
    initial: string,
    edits: readonly { readonly old: string; readonly new: string }[],
  ): { text: string } | { refused: string } {
    let text = initial;
    for (const [i, edit] of edits.entries()) {
      if (!edit.old) return { refused: `edits[${i}]: old and new words` };
      const at = text.indexOf(edit.old);
      if (at < 0) return { refused: `edits[${i}]: these words are not in the notes — read them again` };
      if (text.indexOf(edit.old, at + 1) >= 0) return { refused: `edits[${i}]: these words are in the notes more than once — give more of them` };
      text = text.slice(0, at) + edit.new + text.slice(at + edit.old.length);
    }
    return { text };
  }
}

/** Hands over a one-shot task left for a specific person's workbench assistant. */
export class MemoryTasks {
  static async take(documents: IMemoryDocuments, person: IPersonRef): Promise<IWaitingTask | null> {
    const held = await documents.read(TASK_KEY).catch(() => null) as { by?: unknown; task?: unknown; from?: unknown } | null;
    if (typeof held?.by !== 'string' || typeof held.task !== 'string' || !held.task.trim()) return null;
    if (held.by !== person.id) return null;
    // a task that cannot be taken off the site is not handed over: it would be handed over again
    await documents.delete(TASK_KEY);
    return { task: held.task, from: typeof held.from === 'string' ? held.from : null };
  }
}

/** Manages per-person assistant conversations stored in a person-scoped document folder. */
export class MemoryConversations {
  static folderOf(person: IPersonRef): string {
    return `conversations/${person.id.replace(/[^A-Za-z0-9_.-]/g, '_')}/`;
  }

  static async list(documents: IMemoryDocuments, person: IPersonRef): Promise<IConversationHead[]> {
    const held = await documents.read(`${MemoryConversations.folderOf(person)}index.json`).catch(() => null);
    return Array.isArray(held)
      ? held.filter((c): c is IConversationHead => typeof (c as IConversationHead)?.id === 'string' && typeof (c as IConversationHead).title === 'string')
      : [];
  }

  static async read(documents: IMemoryDocuments, person: IPersonRef, id: string): Promise<IKeptConversation | null> {
    if (!CONVERSATION_ID_RE.test(id)) return null;
    const held = await documents.read(`${MemoryConversations.folderOf(person)}${id}.json`).catch(() => null) as IKeptConversation | null;
    return held && typeof held === 'object' ? held : null;
  }

  static async keep(options: IKeepConversationOptions): Promise<TKept> {
    const { documents, person, id, title, state, now = new Date() } = options;
    if (JSON.stringify(state).length > CONVERSATION_MAX) {
      return { ok: false, code: 'TOO_LARGE', message: 'the conversation is too long to keep — start a new one' };
    }
    const folder = MemoryConversations.folderOf(person);
    const list = await MemoryConversations.list(documents, person);
    const head: IConversationHead = {
      id,
      title: title.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX) || 'A conversation',
      updatedAt: now.toISOString(),
    };
    try {
      await documents.write(`${folder}${id}.json`, { ...head, state });
    } catch {
      // fallback: return an explicit NOT_WRITTEN domain refusal so the conversation stays in the tab
      return { ok: false, code: 'NOT_WRITTEN', message: 'the conversation could not be kept — it stays in this tab' };
    }
    const next = [head, ...list.filter((c) => c.id !== id)];
    for (const old of next.slice(CONVERSATIONS_KEPT)) await documents.delete(`${folder}${old.id}.json`).catch(() => undefined);
    const kept = next.slice(0, CONVERSATIONS_KEPT);
    await documents.write(`${folder}index.json`, kept);
    return { ok: true, conversations: kept };
  }

  static async remove(documents: IMemoryDocuments, person: IPersonRef, id: string): Promise<IConversationHead[]> {
    const folder = MemoryConversations.folderOf(person);
    const list = await MemoryConversations.list(documents, person);
    if (!CONVERSATION_ID_RE.test(id)) return list;
    await documents.delete(`${folder}${id}.json`).catch(() => undefined);
    const left = list.filter((c) => c.id !== id);
    if (left.length !== list.length) await documents.write(`${folder}index.json`, left);
    return left;
  }
}
