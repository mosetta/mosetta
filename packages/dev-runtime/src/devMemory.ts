// Managed-local project memory (notes, web resources, journal) backed by `ISqlStorage`.
// Combines storage logic and HTTP route handler with zero Durable Object or cloudflare:workers APIs.
import { createProjectMemorySchemas, PROJECT_MEMORY_PATH } from '@mosetta/content';
import type { IProjectMemoryTarget, TProjectMemoryKind, TProjectMemoryResult } from '@mosetta/content';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import type { IDevContentEnv, IDevContentPrincipal } from './devContent';
import { DEV_CONTENT_PROFILE } from './devContent';
import type { ISqlStorage } from './nodeSqlStorage';

const schemas = createProjectMemorySchemas(serverSchemaBuilder);
export type TDevProjectMemoryCommand = ReturnType<typeof schemas.command.parse>;
export const parseDevProjectMemoryCommand = (value: unknown): TDevProjectMemoryCommand => schemas.command.parse(value);

interface IRow {
  resource_id: string;
  incarnation: string;
  access_version: number;
  kind: TProjectMemoryKind;
  lookup_key: string;
  scope_id: string;
  state: 'live' | 'tombstone';
  rev: number;
  body: string;
}

interface IState {
  root: string;
  active: string | null;
}

interface IPlan {
  readonly row: IRow;
  readonly expected: IRow | null;
  readonly result: TProjectMemoryResult;
}

const actor = { via: 'local', login: 'Developer' };
const digest = async (value: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))]
  .map((one) => one.toString(16).padStart(2, '0'))
  .join('');
const target = (row: IRow): IProjectMemoryTarget => ({
  resourceId: row.resource_id,
  incarnation: row.incarnation,
  accessVersion: row.access_version,
});
const conflict = (): TProjectMemoryResult => ({
  ok: false,
  code: 'CONFLICT',
  message: 'The document changed. Reload before trying again.',
});
const invalid = (): TProjectMemoryResult => ({
  ok: false,
  code: 'INVALID_INPUT',
  message: 'The request is not valid for this local project.',
});

export class DevProjectMemoryFailure extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

/**
 * Private domain storage in the same SQLite database and transaction boundary as local writer
 * sessions. Neither this class nor its SQL storage is exposed to module isolates.
 */
export class DevProjectMemory {
  constructor(
    private readonly storage: ISqlStorage,
    private readonly root: string,
    private readonly check: () => void,
    private readonly contentQuiescent: () => void,
  ) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS dev_memory_state (id INTEGER PRIMARY KEY CHECK(id=1), root TEXT NOT NULL, active TEXT);
      CREATE TABLE IF NOT EXISTS dev_memory_scopes (id TEXT PRIMARY KEY, title TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dev_memory_documents (resource_id TEXT PRIMARY KEY, incarnation TEXT NOT NULL, access_version INTEGER NOT NULL,
        kind TEXT NOT NULL, lookup_key TEXT NOT NULL, scope_id TEXT NOT NULL REFERENCES dev_memory_scopes(id), state TEXT NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS dev_memory_live_key ON dev_memory_documents(kind,lookup_key) WHERE state='live';
      CREATE TABLE IF NOT EXISTS dev_memory_operations (id TEXT PRIMARY KEY, digest TEXT NOT NULL, plan TEXT NOT NULL, state TEXT NOT NULL, result TEXT);`);
    storage.transaction(() => {
      storage.sql.exec('INSERT OR IGNORE INTO dev_memory_state(id,root,active) VALUES(1,?,NULL)', root);
      storage.sql.exec('INSERT OR IGNORE INTO dev_memory_scopes(id,title) VALUES(\'common\',\'Common\')');
    });
    const state = storage.sql.exec<IState>('SELECT root,active FROM dev_memory_state WHERE id=1').toArray()[0];
    if (state?.root !== root) throw new DevProjectMemoryFailure(503, 'LOCAL_MEMORY_UNCERTAIN');
  }

  /** Shared content/icon entrypoints call this before reading or mutating their own domain. */
  assertQuiescent(): void {
    const state = this.storage.sql.exec<IState>('SELECT root,active FROM dev_memory_state WHERE id=1').toArray()[0];
    if (!state || state.root !== this.root || state.active !== null) {
      throw new DevProjectMemoryFailure(503, 'LOCAL_MEMORY_UNCERTAIN');
    }
  }

  private guarded<T>(run: () => T): T {
    return this.storage.transaction(() => {
      this.check();
      this.contentQuiescent();
      this.assertQuiescent();
      return run();
    });
  }

  private row(kind: TProjectMemoryKind, value: IProjectMemoryTarget): IRow | null {
    const row = this.storage.sql
      .exec<IRow>('SELECT * FROM dev_memory_documents WHERE resource_id=? AND kind=? AND state=\'live\'', value.resourceId, kind)
      .toArray()[0];
    return row?.incarnation === value.incarnation && row.access_version === value.accessVersion && row.scope_id === 'common'
      ? row
      : null;
  }

  private named(kind: TProjectMemoryKind, key: string): IRow | null {
    return this.storage.sql
      .exec<IRow>('SELECT * FROM dev_memory_documents WHERE kind=? AND lookup_key=? AND state=\'live\' AND scope_id=\'common\'', kind, key)
      .toArray()[0] ?? null;
  }

  private fresh(kind: TProjectMemoryKind, key: string, body: object): IRow {
    return {
      resource_id: crypto.randomUUID(),
      incarnation: crypto.randomUUID(),
      access_version: 1,
      kind,
      lookup_key: key,
      scope_id: 'common',
      state: 'live',
      rev: 1,
      body: JSON.stringify(body),
    };
  }

  private reads(command: TDevProjectMemoryCommand): unknown {
    if (command.action === 'readNotes') {
      const row = this.named('notes', 'notes/main');
      return {
        notes: row
          ? { ...schemas.notes.parse(JSON.parse(row.body)), rev: row.rev, scopeId: row.scope_id, target: target(row) }
          : null,
      };
    }
    if (command.action === 'listResources') {
      return {
        resources: this.storage.sql
          .exec<IRow>('SELECT * FROM dev_memory_documents WHERE kind=\'resource\' AND state=\'live\' AND scope_id=\'common\' ORDER BY lookup_key')
          .toArray()
          .map((row) => {
            const parsed = schemas.resource.parse(JSON.parse(row.body));
            return {
              ...parsed,
              id: row.resource_id,
              target: target(row),
              scopeId: row.scope_id,
              kind: parsed.link.kind,
              removable: true,
            };
          }),
      };
    }
    if (command.action === 'readJournal') {
      return {
        entries: this.storage.sql
          .exec<IRow>('SELECT * FROM dev_memory_documents WHERE kind=\'journal\' AND state=\'live\' AND scope_id=\'common\' ORDER BY rowid DESC LIMIT ?', command.input.limit ?? 50)
          .toArray()
          .map((row) => ({ ...schemas.journal.parse(JSON.parse(row.body)), target: target(row), scopeId: row.scope_id })),
      };
    }
    throw new DevProjectMemoryFailure(400, 'INVALID_REQUEST');
  }

  private plan(command: TDevProjectMemoryCommand, resourceKey: string): IPlan | TProjectMemoryResult {
    const at = new Date().toISOString();
    const create = (kind: TProjectMemoryKind, key: string, body: object): IPlan | TProjectMemoryResult => {
      if (this.named(kind, key)) return conflict();
      const row = this.fresh(kind, key, body);
      return { row, expected: null, result: { ok: true, target: target(row), ...(kind === 'notes' ? { rev: 1 } : {}) } };
    };
    if ('scopeId' in command.input && command.input.scopeId !== 'common') return invalid();
    if (command.action === 'createNotes') {
      return create('notes', 'notes/main', { text: command.input.text.trim(), at, by: actor.login });
    }
    if (command.action === 'linkResource') {
      if (command.input.link.kind !== 'web') return invalid();
      const url = new URL(command.input.link.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return invalid();
      return create('resource', 'resources/' + resourceKey, {
        link: { kind: 'web', url: url.href },
        title: url.hostname,
        href: url.href,
        addedBy: actor,
        addedAt: at,
      });
    }
    if (command.action === 'addJournal') {
      return create('journal', 'journal/' + crypto.randomUUID(), { ...command.input, scopeId: undefined, at, by: actor });
    }
    if (!('target' in command.input)) return invalid();
    const kind = command.action === 'unlinkResource'
      ? 'resource'
      : command.action === 'move' || command.action === 'delete'
        ? command.input.kind
        : 'notes';
    const held = this.row(kind, command.input.target);
    if (!held) return conflict();
    const row = { ...held };
    if (command.action === 'delete' || command.action === 'unlinkResource') {
      row.state = 'tombstone';
      row.body = 'null';
    } else if (command.action === 'move') {
      row.scope_id = command.input.scopeId;
      row.access_version += 1;
    } else if (command.action === 'saveNotes' || command.action === 'editNotes') {
      const updated = this.planNotesUpdate(command, held, at);
      if (!updated.ok) return updated.result;
      row.rev += 1;
      row.body = updated.body;
    } else {
      return invalid();
    }
    return {
      row,
      expected: held,
      result: { ok: true, target: target(row), ...(kind === 'notes' && row.state === 'live' ? { rev: row.rev } : {}) },
    };
  }

  private planNotesUpdate(
    command: Extract<TDevProjectMemoryCommand, { action: 'saveNotes' | 'editNotes' }>,
    held: IRow,
    at: string,
  ): { readonly ok: true; readonly body: string } | { readonly ok: false; readonly result: TProjectMemoryResult } {
    if (command.input.rev !== undefined && command.input.rev !== held.rev) {
      return { ok: false, result: conflict() };
    }
    const old = schemas.notes.parse(JSON.parse(held.body));
    let text = old.text;
    if (command.action === 'saveNotes') {
      text = command.input.text;
    } else {
      const input = command.input;
      if (
        (input.text === undefined && input.append === undefined && !input.edits)
        || (input.text !== undefined && (input.append !== undefined || input.edits || input.rev === undefined))
      ) {
        return { ok: false, result: invalid() };
      }
      if (input.text !== undefined) text = input.text;
      for (const edit of input.edits ?? []) {
        const index = text.indexOf(edit.old);
        if (index < 0 || text.indexOf(edit.old, index + edit.old.length) >= 0) {
          return { ok: false, result: conflict() };
        }
        text = text.slice(0, index) + edit.new + text.slice(index + edit.old.length);
      }
      if (input.append !== undefined) text += `${text ? '\n' : ''}${input.append}`;
    }
    text = text.trim();
    if (text.length > 8000) return { ok: false, result: conflict() };
    const by = command.action === 'editNotes' || command.input.byAssistant
      ? `${actor.login} (assistant)`
      : actor.login;
    return { ok: true, body: JSON.stringify({ text, at, by }) };
  }

  async command(raw: unknown): Promise<unknown> {
    const command = parseDevProjectMemoryCommand(raw);
    if (['readNotes', 'listResources', 'readJournal'].includes(command.action)) {
      return this.guarded(() => this.reads(command));
    }
    const key = command.action === 'linkResource' && command.input.link.kind === 'web'
      ? await digest(new URL(command.input.link.url).href)
      : '';
    const plan = this.guarded(() => this.plan(command, key));
    if (!('row' in plan)) return plan;
    const serialized = JSON.stringify(plan);
    const hash = await digest(serialized);
    const id = crypto.randomUUID();
    let claimed = false;
    try {
      this.guarded(() => {
        this.storage.sql.exec('INSERT INTO dev_memory_operations(id,digest,plan,state) VALUES(?,?,?,\'executing\')', id, hash, serialized);
        this.storage.sql.exec('UPDATE dev_memory_state SET active=? WHERE id=1', id);
        claimed = true;
      });
      this.storage.transaction(() => {
        // No await separates this session check, CAS and the actual protected SQL write.
        this.check();
        this.contentQuiescent();
        const state = this.storage.sql.exec<IState>('SELECT root,active FROM dev_memory_state WHERE id=1').toArray()[0];
        if (state?.root !== this.root || state.active !== id) {
          throw new DevProjectMemoryFailure(503, 'LOCAL_MEMORY_UNCERTAIN');
        }
        if (plan.expected) {
          const held = this.row(plan.expected.kind, target(plan.expected));
          if (!held || held.rev !== plan.expected.rev || held.body !== plan.expected.body) {
            throw new DevProjectMemoryFailure(409, 'CONFLICT');
          }
        } else if (this.named(plan.row.kind, plan.row.lookup_key)) {
          throw new DevProjectMemoryFailure(409, 'CONFLICT');
        }
        const row = plan.row;
        this.storage.sql.exec(
          `INSERT INTO dev_memory_documents(resource_id,incarnation,access_version,kind,lookup_key,scope_id,state,rev,body) VALUES(?,?,?,?,?,?,?,?,?)
            ON CONFLICT(resource_id) DO UPDATE SET access_version=excluded.access_version,scope_id=excluded.scope_id,state=excluded.state,rev=excluded.rev,body=excluded.body`,
          row.resource_id,
          row.incarnation,
          row.access_version,
          row.kind,
          row.lookup_key,
          row.scope_id,
          row.state,
          row.rev,
          row.body,
        );
        this.storage.sql.exec('UPDATE dev_memory_operations SET state=\'completed\',result=? WHERE id=? AND digest=?', JSON.stringify(plan.result), id, hash);
        this.storage.sql.exec('UPDATE dev_memory_state SET active=NULL WHERE id=1 AND active=?', id);
      });
      return plan.result;
    } catch (error) {
      if (claimed) {
        try {
          this.storage.transaction(() => {
            this.storage.sql.exec('UPDATE dev_memory_state SET active=? WHERE id=1', id);
            this.storage.sql.exec('UPDATE dev_memory_operations SET state=\'uncertain\' WHERE id=?', id);
          });
        } catch {
          // Storage itself may be unavailable; no retry or compensating mutation is issued.
        }
        throw new DevProjectMemoryFailure(503, 'LOCAL_MEMORY_UNCERTAIN');
      }
      throw error;
    }
  }
}

const json = (status: number, body: unknown) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

export const DEV_MEMORY_REVOKE_PATH = '/__mosetta__/dev/session/revoke';

/** The canonical path and principal are selected by devServer, never decoded or trusted from JSON. */
export async function handleDevProjectMemory(
  request: Request,
  env: IDevContentEnv,
  principal: IDevContentPrincipal | null,
  path: string,
): Promise<Response | null> {
  if (![PROJECT_MEMORY_PATH, DEV_MEMORY_REVOKE_PATH].includes(path)) return null;
  if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE || !env.DEV_CONTENT_PROJECT || !env.DEV_CONTENT_ROOT) {
    return json(503, { error: { code: 'LOCAL_PROFILE_REQUIRED' } });
  }
  if (!principal || !/^[a-f0-9]{64}$/.test(principal.session)) {
    return json(403, { error: { code: 'LOCAL_WRITE_PRINCIPAL_REQUIRED' } });
  }
  if (request.method !== 'POST') return json(405, { error: { code: 'METHOD' } });
  if (new URL(request.url).search) return json(400, { error: { code: 'INVALID_REQUEST' } });
  if (request.headers.has('cookie') && request.headers.get('origin') !== new URL(request.url).origin) {
    return json(403, { error: { code: 'LOCAL_CALLBACK_REFUSED' } });
  }
  const project = env.DEV_CONTENT_PROJECT;
  if (path === DEV_MEMORY_REVOKE_PATH) {
    if (await request.text()) return json(400, { error: { code: 'INVALID_REQUEST' } });
    const reply = await project.revokeSession(principal);
    return json(reply.status, reply.body);
  }
  if (Number(request.headers.get('content-length') ?? 0) > 64 * 1024) {
    return json(413, { error: { code: 'TOO_LARGE' } });
  }
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return json(400, { error: { code: 'INVALID_REQUEST' } });
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).length > 64 * 1024) {
    return json(413, { error: { code: 'TOO_LARGE' } });
  }
  let command: TDevProjectMemoryCommand;
  try {
    command = parseDevProjectMemoryCommand(JSON.parse(text));
  } catch {
    return json(400, { error: { code: 'INVALID_REQUEST' } });
  }
  try {
    const reply = await project.projectMemory(principal, command);
    return json(reply.status, reply.body);
  } catch (error) {
    return error instanceof DevProjectMemoryFailure
      ? json(error.status, { error: { code: error.code } })
      : json(503, { error: { code: 'LOCAL_MEMORY_UNAVAILABLE' } });
  }
}
