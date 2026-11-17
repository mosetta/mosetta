// THE WORDS OF A SITE'S MEMORY, apart from the actions that speak them (memory.server.ts): over the
// site's content — JSON documents by path — and its own database. Kept in the formats the platform
// kept them in before (ADR-0081), so nothing written then is lost: `notes.json`,
// `conversations/<person>/…`, and the rows of what the site links and of its journal.
import type { IMigration } from '@mosetta/server-action/server';
import type {
  IConversationHead, IConversationState, IJournalEntry, IKeptConversation, INotes, IPersonRef, IResource, IWaitingTask,
  TKept, TNotesWrite, TResourceLink, TResourcesChange,
} from './memoryCommon';

/** what the memory needs of the site's content: JSON documents by path */
export interface IMemoryDocuments {
  read(path: string): Promise<unknown>;
  write(path: string, json: unknown): Promise<void>;
  delete(path: string): Promise<void>;
}

/** what it needs of the site's database — the D1-shaped client's words */
export interface IMemoryDatabase {
  prepare(sql: string): { bind(...values: unknown[]): { all<T>(): Promise<{ results: T[] }>; run(): Promise<unknown> } };
  migrate(steps: readonly IMigration[]): Promise<unknown>;
}

// ---- notes ----

export const NOTES_KEY = 'notes.json';
/** what the notes may hold, in characters — a page of text, read at the start of every conversation */
export const NOTES_MAX = 8_000;

const NONE: INotes = { text: '', rev: 0, at: null, by: null };

export async function readNotes(documents: IMemoryDocuments): Promise<INotes> {
  const held = await documents.read(NOTES_KEY).catch(() => null) as Partial<INotes> | null;
  return typeof held?.text === 'string' && Number.isSafeInteger(held.rev)
    ? { text: held.text, rev: Number(held.rev), at: typeof held.at === 'string' ? held.at : null, by: typeof held.by === 'string' ? held.by : null }
    : NONE;
}

const normalized = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();

/** the notes written over the revision `rev` — refused when somebody wrote them since */
export async function writeNotes(documents: IMemoryDocuments, text: string, by: string, rev: number, now: Date = new Date()): Promise<TNotesWrite> {
  const held = await readNotes(documents);
  const next = normalized(text);
  if (next.length > NOTES_MAX) {
    return { ok: false, code: 'TOO_LONG', message: `the notes hold at most ${NOTES_MAX} characters (these are ${next.length}) — keep what matters`, notes: held };
  }
  if (held.rev !== rev) return { ok: false, code: 'CONFLICT', message: 'the notes were written meanwhile — read them again', notes: held };
  const notes: INotes = { text: next, rev: held.rev + 1, at: now.toISOString(), by };
  try {
    await documents.write(NOTES_KEY, notes);
  } catch {
    return { ok: false, code: 'NOT_WRITTEN', message: 'the notes could not be written — try again', notes: held };
  }
  return { ok: true, notes };
}

// ---- a task left for the assistant ----

/**
 * Where a task waits for the workbench's assistant: left in the site's content by whoever made the
 * site for a person (the cabinet, moving a site in — the person's own words made a task of), handed
 * to that person's workbench once.
 */
export const TASK_KEY = 'task.json';

/**
 * The task waiting for this person, taken: it is gone from the site, so it is handed over once.
 * Only the person it was left for takes it — a link can set no site's assistant to work. Null:
 * nothing waits for them.
 */
export async function takeTask(documents: IMemoryDocuments, person: IPersonRef): Promise<IWaitingTask | null> {
  const held = await documents.read(TASK_KEY).catch(() => null) as { by?: unknown; task?: unknown; from?: unknown } | null;
  if (typeof held?.by !== 'string' || typeof held.task !== 'string' || !held.task.trim()) return null;
  if (held.by !== person.id) return null;
  // a task that cannot be taken off the site is not handed over: it would be handed over again
  await documents.delete(TASK_KEY);
  return { task: held.task, from: typeof held.from === 'string' ? held.from : null };
}

/** what an assistant asks of the notes: exact replacements, a line or more added, or the whole new text by the revision read */
export interface INotesEdit {
  readonly edits?: readonly { readonly old: string; readonly new: string }[];
  readonly append?: string;
  readonly text?: string;
  readonly rev?: number;
}

/**
 * The notes as an assistant's edit leaves them, from the notes as they are — or why not, in words
 * the assistant can act on. Replacements and additions keep what an editor wrote meanwhile.
 */
export function editedNotes(held: INotes, asked: INotesEdit): { text: string } | { refused: string } {
  const edits = asked.edits ?? [];
  const append = asked.append?.trim() ?? '';
  const whole = asked.text ?? null;
  if (whole === null && !edits.length && !append) return { refused: 'give edits, append or text' };
  if (whole !== null && (edits.length || append)) return { refused: 'text replaces the whole notes: give it alone' };
  if (whole !== null && asked.rev !== undefined && asked.rev !== held.rev) return { refused: `the notes changed since rev ${asked.rev} (now ${held.rev}) — read them again` };
  let text = whole ?? held.text;
  for (const [i, edit] of edits.entries()) {
    if (!edit.old) return { refused: `edits[${i}]: old and new words` };
    const at = text.indexOf(edit.old);
    if (at < 0) return { refused: `edits[${i}]: these words are not in the notes — read them again` };
    if (text.indexOf(edit.old, at + 1) >= 0) return { refused: `edits[${i}]: these words are in the notes more than once — give more of them` };
    text = text.slice(0, at) + edit.new + text.slice(at + edit.old.length);
  }
  if (append) text = text.trim() ? `${text.trimEnd()}\n${append}` : append;
  return { text };
}

// ---- conversations: each person's own, in a folder of theirs ----

/** how many a person keeps on a site — the oldest go */
export const CONVERSATIONS_KEPT = 50;
/** what one conversation may weigh — a long one with every tool's answer */
export const CONVERSATION_MAX = 4 * 1024 * 1024;
export const CONVERSATION_ID_RE = /^[a-z0-9-]{8,64}$/;
const TITLE_MAX = 120;

/** a person's own conversations: a folder named by their id */
const folderOf = (person: IPersonRef): string => `conversations/${person.id.replace(/[^A-Za-z0-9_.-]/g, '_')}/`;

export async function conversationsOf(documents: IMemoryDocuments, person: IPersonRef): Promise<IConversationHead[]> {
  const held = await documents.read(`${folderOf(person)}index.json`).catch(() => null);
  return Array.isArray(held)
    ? held.filter((c): c is IConversationHead => typeof (c as IConversationHead)?.id === 'string' && typeof (c as IConversationHead).title === 'string')
    : [];
}

export async function conversationOf(documents: IMemoryDocuments, person: IPersonRef, id: string): Promise<IKeptConversation | null> {
  if (!CONVERSATION_ID_RE.test(id)) return null;
  const held = await documents.read(`${folderOf(person)}${id}.json`).catch(() => null) as IKeptConversation | null;
  return held && typeof held === 'object' ? held : null;
}

export async function keepConversation(documents: IMemoryDocuments, person: IPersonRef, id: string, title: string, state: IConversationState, now: Date = new Date()): Promise<TKept> {
  if (JSON.stringify(state).length > CONVERSATION_MAX) return { ok: false, code: 'TOO_LARGE', message: 'the conversation is too long to keep — start a new one' };
  const folder = folderOf(person);
  const list = await conversationsOf(documents, person);
  const head: IConversationHead = { id, title: title.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX) || 'A conversation', updatedAt: now.toISOString() };
  try {
    await documents.write(`${folder}${id}.json`, { ...head, state });
  } catch {
    return { ok: false, code: 'NOT_WRITTEN', message: 'the conversation could not be kept — it stays in this tab' };
  }
  // the newest first; past what a person keeps, the oldest go — their files too
  const next = [head, ...list.filter((c) => c.id !== id)];
  for (const old of next.slice(CONVERSATIONS_KEPT)) await documents.delete(`${folder}${old.id}.json`).catch(() => undefined);
  const kept = next.slice(0, CONVERSATIONS_KEPT);
  await documents.write(`${folder}index.json`, kept);
  return { ok: true, conversations: kept };
}

export async function removeConversation(documents: IMemoryDocuments, person: IPersonRef, id: string): Promise<IConversationHead[]> {
  const folder = folderOf(person);
  const list = await conversationsOf(documents, person);
  if (!CONVERSATION_ID_RE.test(id)) return list;
  await documents.delete(`${folder}${id}.json`).catch(() => undefined);
  const left = list.filter((c) => c.id !== id);
  if (left.length !== list.length) await documents.write(`${folder}index.json`, left);
  return left;
}

// ---- what the site links from outside, and its journal: the site's own database ----

export const MEMORY_MIGRATIONS: readonly IMigration[] = [{
  name: 'mosetta-editor/0001-memory',
  sql: `CREATE TABLE IF NOT EXISTS editor_resources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  title TEXT NOT NULL,
  added_by_via TEXT NOT NULL,
  added_by_login TEXT NOT NULL,
  added_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS editor_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  by_via TEXT NOT NULL,
  by_login TEXT NOT NULL,
  source TEXT NOT NULL,
  action TEXT NOT NULL,
  summary TEXT NOT NULL,
  UNIQUE (at, by_via, by_login, action, summary)
);
CREATE INDEX IF NOT EXISTS editor_journal_at ON editor_journal (at);`,
}, {
  // who linked a resource, by their id: the one who may unlink it. NULL — linked before ids were
  // kept: nobody knows who by, and any editor unlinks it
  name: 'mosetta-editor/0002-linked-by-id',
  sql: 'ALTER TABLE editor_resources ADD COLUMN added_by_id TEXT;',
}];

/** moving a site in leaves what it links here, for the site's own code to take in once */
export const RESOURCES_SEED_KEY = 'resources.seed.json';

/** the id a link is kept under: a repository's name and an address, as compared */
export function resourceIdOf(link: TResourceLink): string {
  return link.kind === 'github' ? `github:${link.fullName.toLowerCase()}` : `web:${link.url}`;
}

/** a site's address as people write it — `acme.com`, `https://acme.com/blog` — or null */
export function webAddressOf(input: unknown): string | null {
  if (typeof input !== 'string' || !input.trim() || input.length > 2048) return null;
  const raw = input.trim();
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname.includes('.') || url.username || url.password) return null;
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

interface IResourceRow {
  readonly id: string;
  readonly kind: string;
  readonly ref: string;
  readonly title: string;
  readonly added_by_via: string;
  readonly added_by_login: string;
  readonly added_by_id: string | null;
  readonly added_at: string;
}

function resourceOf(row: IResourceRow, person: IPersonRef | null): IResource | null {
  let held: Record<string, unknown>;
  try {
    held = JSON.parse(row.ref) as Record<string, unknown>;
  } catch {
    return null;
  }
  const link: TResourceLink | null = row.kind === 'github' && typeof held.fullName === 'string' && Number.isSafeInteger(held.installationId)
    ? { kind: 'github', fullName: held.fullName, installationId: Number(held.installationId) }
    : row.kind === 'web' && typeof held.url === 'string' ? { kind: 'web', url: held.url } : null;
  if (!link) return null;
  const addedBy = { via: row.added_by_via, login: row.added_by_login };
  return {
    id: row.id,
    kind: link.kind,
    link,
    title: row.title,
    href: link.kind === 'github' ? `https://github.com/${link.fullName}` : link.url,
    addedBy,
    addedAt: row.added_at,
    removable: person !== null && (row.added_by_id === null || row.added_by_id === person.id),
  };
}

const refOf = (link: TResourceLink): string => JSON.stringify(link.kind === 'github' ? { fullName: link.fullName, installationId: link.installationId } : { url: link.url });

interface IResourceSeed {
  readonly link: TResourceLink;
  readonly title: string;
  readonly addedBy: IPersonRef;
  readonly addedAt: string;
}

/** Validate the entire seed before any import; legacy authors require an operator mapping. */
function resourceSeed(input: unknown): IResourceSeed | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const row = input as Record<string, unknown>;
  if (Object.keys(row).some((key) => !['id', 'link', 'title', 'addedBy', 'addedAt'].includes(key))
    || typeof row.title !== 'string' || row.title.length > 200 || typeof row.addedAt !== 'string' || !Number.isFinite(Date.parse(row.addedAt))
    || !row.addedBy || typeof row.addedBy !== 'object' || Array.isArray(row.addedBy)
    || !row.link || typeof row.link !== 'object' || Array.isArray(row.link)) return null;
  const person = row.addedBy as Record<string, unknown>;
  if (Object.keys(person).some((key) => !['id', 'via', 'login'].includes(key))
    || typeof person.id !== 'string' || !/^[A-Za-z0-9_.-]{1,200}$/.test(person.id)
    || typeof person.via !== 'string' || !person.via || typeof person.login !== 'string' || !person.login) return null;
  const value = row.link as Record<string, unknown>;
  let link: TResourceLink;
  if (value.kind === 'github' && typeof value.fullName === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.fullName)
    && Number.isSafeInteger(value.installationId) && Number(value.installationId) > 0
    && Object.keys(value).every((key) => ['kind', 'fullName', 'installationId'].includes(key))) {
    link = { kind: 'github', fullName: value.fullName, installationId: Number(value.installationId) };
  } else if (value.kind === 'web' && typeof value.url === 'string' && webAddressOf(value.url)
    && Object.keys(value).every((key) => ['kind', 'url'].includes(key))) {
    link = { kind: 'web', url: value.url };
  } else return null;
  if (row.id !== undefined && row.id !== resourceIdOf(link)) return null;
  return { link, title: row.title, addedBy: { id: person.id, via: person.via, login: person.login }, addedAt: row.addedAt };
}

/**
 * The memory over the site's database: its schema made first — once an isolate, which serves one
 * site (a failure is tried again on the next request).
 */
export class SiteMemory {
  private static ready: Promise<unknown> | null = null;

  constructor(private readonly db: IMemoryDatabase, private readonly documents: IMemoryDocuments) {}

  /** the schema asked again on the next request — another database is behind it (tests) */
  static forgetSchema(): void {
    SiteMemory.ready = null;
  }

  private schema(): Promise<unknown> {
    SiteMemory.ready ??= this.db.migrate(MEMORY_MIGRATIONS).catch((e: unknown) => {
      SiteMemory.ready = null;
      throw e;
    });
    return SiteMemory.ready;
  }

  private async put(resource: { link: TResourceLink; title: string; addedBy: IPersonRef; addedAt: string }): Promise<void> {
    await this.db.prepare('INSERT INTO editor_resources (id, kind, ref, title, added_by_via, added_by_login, added_by_id, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) '
      + 'ON CONFLICT (id) DO UPDATE SET ref = excluded.ref, title = excluded.title')
      .bind(resourceIdOf(resource.link), resource.link.kind, refOf(resource.link), resource.title.slice(0, 200), resource.addedBy.via, resource.addedBy.login.toLowerCase(), resource.addedBy.id, resource.addedAt)
      .run();
  }

  /** what moving the site in left in its content, taken in once */
  private async seeded(): Promise<void> {
    const seed = await this.documents.read(RESOURCES_SEED_KEY).catch(() => null);
    if (!Array.isArray(seed)) return;
    const accepted = seed.map((item: unknown) => resourceSeed(item));
    if (accepted.some((item) => item === null)) return;
    const rows = accepted as IResourceSeed[];
    if (new Set(rows.map((item) => resourceIdOf(item.link))).size !== rows.length) return;
    for (const item of rows) await this.put(item);
    // Known-ID seeds keep the existing path. Atomic import plus conditional source consumption
    // belongs to the private Root import port; this delete is not a compare-and-swap operation.
    await this.documents.delete(RESOURCES_SEED_KEY).catch(() => undefined);
  }

  async resources(person: IPersonRef | null): Promise<IResource[]> {
    await this.schema();
    await this.seeded();
    const { results } = await this.db.prepare('SELECT * FROM editor_resources ORDER BY added_at, id').bind().all<IResourceRow>();
    return results.map((row) => resourceOf(row, person)).filter((r): r is IResource => r !== null);
  }

  async link(person: IPersonRef, asked: TResourceLink, now: Date = new Date()): Promise<TResourcesChange> {
    let link: TResourceLink;
    let title: string;
    if (asked.kind === 'web') {
      const url = webAddressOf(asked.url);
      if (!url) return { ok: false, code: 'BAD_LINK', message: 'url: a site\'s address' };
      link = { kind: 'web', url };
      title = new URL(url).host;
    } else {
      const fullName = typeof asked.fullName === 'string' ? asked.fullName.trim() : '';
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName) || !Number.isSafeInteger(asked.installationId)) {
        return { ok: false, code: 'BAD_LINK', message: 'a repository: its "owner/name" and the installation that reads it' };
      }
      link = { kind: 'github', fullName, installationId: asked.installationId };
      title = fullName;
    }
    await this.schema();
    await this.put({ link, title, addedBy: person, addedAt: now.toISOString() });
    return { ok: true, resources: await this.resources(person) };
  }

  async unlink(person: IPersonRef, id: string): Promise<TResourcesChange> {
    const held = (await this.resources(person)).find((r) => r.id === id);
    if (!held) return { ok: false, code: 'NOT_FOUND', message: 'nothing of the site is linked under that id' };
    if (!held.removable) return { ok: false, code: 'NOT_THEIRS', message: `${held.addedBy.login} linked it — they unlink it` };
    await this.db.prepare('DELETE FROM editor_resources WHERE id = ?').bind(id).run();
    return { ok: true, resources: await this.resources(person) };
  }

  async journal(limit = 50): Promise<IJournalEntry[]> {
    await this.schema();
    const { results } = await this.db.prepare('SELECT at, by_via, by_login, source, action, summary FROM editor_journal ORDER BY at DESC, id DESC LIMIT ?')
      .bind(Math.min(Math.max(1, Math.floor(limit)), 200))
      .all<{ at: string; by_via: string; by_login: string; source: string; action: string; summary: string }>();
    return results.map((r) => ({ at: r.at, by: { via: r.by_via, login: r.by_login }, source: r.source === 'editor' ? 'editor' : 'assistant', action: r.action, summary: r.summary }));
  }

  async write(entry: IJournalEntry): Promise<void> {
    await this.schema();
    await this.db.prepare('INSERT OR IGNORE INTO editor_journal (at, by_via, by_login, source, action, summary) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(entry.at, entry.by.via, entry.by.login.toLowerCase(), entry.source, entry.action.slice(0, 80), entry.summary.slice(0, 500))
      .run();
  }
}
