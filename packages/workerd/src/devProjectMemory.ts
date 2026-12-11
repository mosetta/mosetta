import type { DurableObjectState } from 'cloudflare:workers';
import type { IProjectMemoryTarget, TProjectMemoryKind, TProjectMemoryResult } from '@mosetta/content';
import { Errors } from '@mosetta/core';
import {
  applyNotesUpdate,
  buildWebResourceBody,
  LOCAL_MEMORY_ACTOR,
  memoryConflictResult,
  memoryInvalidResult,
  memorySchemas,
  memoryTargetOf,
  parseDevProjectMemoryCommand,
} from './devProjectMemoryPlan';
import type {
  IMemoryPlan,
  IMemoryRow,
  TMemoryMutationCommand,
  TMemoryReadCommand,
} from './devProjectMemoryPlan';
import { sha256Hex } from './devShared';
import { DevProjectMemoryFailure } from './errors';

export { DevProjectMemoryFailure } from './errors';
export { parseDevProjectMemoryCommand } from './devProjectMemoryPlan';
export type { TDevProjectMemoryCommand } from './devProjectMemoryPlan';

type TStorage = DurableObjectState['storage'];

interface IState {
  root: string;
  active: string | null;
}

const SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dev_memory_state (id INTEGER PRIMARY KEY CHECK(id=1), root TEXT NOT NULL, active TEXT);
  CREATE TABLE IF NOT EXISTS dev_memory_scopes (id TEXT PRIMARY KEY, title TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS dev_memory_documents (resource_id TEXT PRIMARY KEY, incarnation TEXT NOT NULL, access_version INTEGER NOT NULL,
    kind TEXT NOT NULL, lookup_key TEXT NOT NULL, scope_id TEXT NOT NULL REFERENCES dev_memory_scopes(id), state TEXT NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS dev_memory_live_key ON dev_memory_documents(kind,lookup_key) WHERE state='live';
  CREATE TABLE IF NOT EXISTS dev_memory_operations (id TEXT PRIMARY KEY, digest TEXT NOT NULL, plan TEXT NOT NULL, state TEXT NOT NULL, result TEXT);`;

/**
 * Private domain storage in the SAME actor and transaction as the local writer sessions.
 * The synchronous check must verify the original server-created principal on every primitive.
 * Neither this class nor its SQL/storage binding is exported to a module isolate.
 */
export class DevProjectMemory {
  private readonly storage: TStorage;

  private readonly root: string;

  private readonly check: () => void;

  private readonly contentQuiescent: () => void;

  constructor(...[storage, root, check, contentQuiescent]: [storage: TStorage, root: string, check: () => void, contentQuiescent: () => void]) {
    this.storage = storage;
    this.root = root;
    this.check = check;
    this.contentQuiescent = contentQuiescent;
    storage.sql.exec(SCHEMA_SQL);
    storage.transactionSync(() => {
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
    return this.storage.transactionSync(() => {
      this.check();
      this.contentQuiescent();
      this.assertQuiescent();
      return run();
    });
  }

  private row(kind: TProjectMemoryKind, value: IProjectMemoryTarget): IMemoryRow | null {
    const row = this.storage.sql
      .exec<IMemoryRow>('SELECT * FROM dev_memory_documents WHERE resource_id=? AND kind=? AND state=\'live\'', value.resourceId, kind)
      .toArray()[0];
    return row?.incarnation === value.incarnation && row.access_version === value.accessVersion && row.scope_id === 'common'
      ? row
      : null;
  }

  private named(kind: TProjectMemoryKind, key: string): IMemoryRow | null {
    return this.storage.sql
      .exec<IMemoryRow>('SELECT * FROM dev_memory_documents WHERE kind=? AND lookup_key=? AND state=\'live\' AND scope_id=\'common\'', kind, key)
      .toArray()[0] ?? null;
  }

  private createPlan(kind: TProjectMemoryKind, key: string, body: object): IMemoryPlan | TProjectMemoryResult {
    if (this.named(kind, key)) return memoryConflictResult();
    const row: IMemoryRow = {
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
    return { row, expected: null, result: { ok: true, target: memoryTargetOf(row), ...(kind === 'notes' ? { rev: 1 } : {}) } };
  }

  private readNotesPayload(): { readonly notes: unknown } {
    const row = this.named('notes', 'notes/main');
    return { notes: row ? { ...memorySchemas.notes.parse(JSON.parse(row.body)), rev: row.rev, scopeId: row.scope_id, target: memoryTargetOf(row) } : null };
  }

  private readResourcesPayload(): { readonly resources: unknown[] } {
    const rows = this.storage.sql
      .exec<IMemoryRow>('SELECT * FROM dev_memory_documents WHERE kind=\'resource\' AND state=\'live\' AND scope_id=\'common\' ORDER BY lookup_key')
      .toArray();
    return {
      resources: rows.map((row) => {
        const parsed = memorySchemas.resource.parse(JSON.parse(row.body));
        return { ...parsed, id: row.resource_id, target: memoryTargetOf(row), scopeId: row.scope_id, kind: parsed.link.kind, removable: true };
      }),
    };
  }

  private readJournalPayload(limit = 50): { readonly entries: unknown[] } {
    const rows = this.storage.sql
      .exec<IMemoryRow>('SELECT * FROM dev_memory_documents WHERE kind=\'journal\' AND state=\'live\' AND scope_id=\'common\' ORDER BY rowid DESC LIMIT ?', limit)
      .toArray();
    return { entries: rows.map((row) => ({ ...memorySchemas.journal.parse(JSON.parse(row.body)), target: memoryTargetOf(row), scopeId: row.scope_id })) };
  }

  private reads(command: TMemoryReadCommand): unknown {
    switch (command.action) {
      case 'readHomeMemory':
        return {
          ...this.readNotesPayload(),
          ...this.readResourcesPayload(),
          ...this.readJournalPayload(command.input.journalLimit),
        };
      case 'readNotes':
        return this.readNotesPayload();
      case 'listResources':
        return this.readResourcesPayload();
      case 'readJournal':
        return this.readJournalPayload(command.input.limit);
      default:
        return Errors.assertNever(command, 'DevProjectMemory.reads');
    }
  }

  private planTargetMutation(
    command: Extract<TMemoryMutationCommand, { action: 'delete' | 'unlinkResource' | 'move' }>,
  ): IMemoryPlan | TProjectMemoryResult {
    const kind: TProjectMemoryKind = command.action === 'unlinkResource' ? 'resource' : command.input.kind;
    const held = this.row(kind, command.input.target);
    if (!held) return memoryConflictResult();
    if (command.action === 'move') {
      const row: IMemoryRow = { ...held, scope_id: command.input.scopeId, access_version: held.access_version + 1 };
      return { row, expected: held, result: { ok: true, target: memoryTargetOf(row), ...(kind === 'notes' ? { rev: row.rev } : {}) } };
    }
    const row: IMemoryRow = { ...held, state: 'tombstone', body: 'null' };
    return { row, expected: held, result: { ok: true, target: memoryTargetOf(row) } };
  }

  private plan(command: TMemoryMutationCommand, resourceKey: string): IMemoryPlan | TProjectMemoryResult {
    const at = new Date().toISOString();
    if ('scopeId' in command.input && command.input.scopeId !== 'common') return memoryInvalidResult();
    switch (command.action) {
      case 'createNotes':
        return this.createPlan('notes', 'notes/main', { text: command.input.text.trim(), at, by: LOCAL_MEMORY_ACTOR.login });
      case 'linkResource': {
        const body = buildWebResourceBody(command.input, at);
        return body ? this.createPlan('resource', `resources/${resourceKey}`, body) : memoryInvalidResult();
      }
      case 'addJournal':
        return this.createPlan('journal', `journal/${crypto.randomUUID()}`, { ...command.input, scopeId: undefined, at, by: LOCAL_MEMORY_ACTOR });
      case 'delete':
      case 'unlinkResource':
      case 'move':
        return this.planTargetMutation(command);
      case 'saveNotes':
      case 'editNotes': {
        const held = this.row('notes', command.input.target);
        return held ? applyNotesUpdate(command, held, at) : memoryConflictResult();
      }
      default:
        return Errors.assertNever(command, 'DevProjectMemory.plan');
    }
  }

  private commitPlan(plan: IMemoryPlan, id: string, hash: string): void {
    this.storage.transactionSync(() => {
      // No await separates this session check, CAS and the actual protected SQL write.
      this.check();
      this.contentQuiescent();
      const state = this.storage.sql.exec<IState>('SELECT root,active FROM dev_memory_state WHERE id=1').toArray()[0];
      if (state?.root !== this.root || state.active !== id) throw new DevProjectMemoryFailure(503, 'LOCAL_MEMORY_UNCERTAIN');
      if (plan.expected) {
        const held = this.row(plan.expected.kind, memoryTargetOf(plan.expected));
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
        row.resource_id, row.incarnation, row.access_version, row.kind, row.lookup_key, row.scope_id, row.state, row.rev, row.body,
      );
      this.storage.sql.exec('UPDATE dev_memory_operations SET state=\'completed\',result=? WHERE id=? AND digest=?', JSON.stringify(plan.result), id, hash);
      this.storage.sql.exec('UPDATE dev_memory_state SET active=NULL WHERE id=1 AND active=?', id);
    });
  }

  private markUncertain(id: string): void {
    try {
      this.storage.transactionSync(() => {
        this.storage.sql.exec('UPDATE dev_memory_state SET active=? WHERE id=1', id);
        this.storage.sql.exec('UPDATE dev_memory_operations SET state=\'uncertain\' WHERE id=?', id);
      });
    } catch {
      // fallback: storage itself may be unavailable; no retry or compensating mutation is issued
    }
  }

  async command(raw: unknown): Promise<unknown> {
    const command = parseDevProjectMemoryCommand(raw);
    if (command.action === 'readHomeMemory' || command.action === 'readNotes' || command.action === 'listResources' || command.action === 'readJournal') {
      return this.guarded(() => this.reads(command));
    }
    const key = command.action === 'linkResource' && command.input.link.kind === 'web'
      ? await sha256Hex(new URL(command.input.link.url).href)
      : '';
    const plan = this.guarded(() => this.plan(command, key));
    if (!('row' in plan)) return plan;
    const serialized = JSON.stringify(plan);
    const hash = await sha256Hex(serialized);
    const id = crypto.randomUUID();
    let claimed = false;
    try {
      this.guarded(() => {
        this.storage.sql.exec('INSERT INTO dev_memory_operations(id,digest,plan,state) VALUES(?,?,?,\'executing\')', id, hash, serialized);
        this.storage.sql.exec('UPDATE dev_memory_state SET active=? WHERE id=1', id);
        claimed = true;
      });
      this.commitPlan(plan, id, hash);
      return plan.result;
    } catch (error) {
      if (claimed) {
        // An unknown storage outcome keeps its immutable plan and blocks every domain after restart.
        this.markUncertain(id);
        throw new DevProjectMemoryFailure(503, 'LOCAL_MEMORY_UNCERTAIN');
      }
      throw error;
    }
  }
}
