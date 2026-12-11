// Managed-local project memory (notes, web resources, journal) backed by `ISqlStorage`.
import type { IProjectMemoryTarget, TProjectMemoryKind, TProjectMemoryResult } from '@mosetta/content';
import {
  applyNotesEdits,
  MEMORY_ACTOR,
  memoryConflict,
  memoryInvalid,
  memorySchemas,
  memoryTargetOf,
  parseDevProjectMemoryCommand,
} from './devMemoryPlan';
import type { IMemoryPlan, IMemoryRow, IMemoryState, TDevProjectMemoryCommand } from './devMemoryPlan';
import { DEV_MEMORY_REVOKE_PATH, handleDevProjectMemory } from './devMemoryRoute';
import { sha256Hex } from './devUtils';
import { DevProjectMemoryFailure } from './errors';
import type { ISqlStorage } from './nodeSqlStorage';

export { DEV_MEMORY_REVOKE_PATH, DevProjectMemoryFailure, handleDevProjectMemory, parseDevProjectMemoryCommand };
export type { TDevProjectMemoryCommand };

const MEMORY_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS dev_memory_state (id INTEGER PRIMARY KEY CHECK(id=1), root TEXT NOT NULL, active TEXT);
  CREATE TABLE IF NOT EXISTS dev_memory_scopes (id TEXT PRIMARY KEY, title TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS dev_memory_documents (resource_id TEXT PRIMARY KEY, incarnation TEXT NOT NULL, access_version INTEGER NOT NULL,
    kind TEXT NOT NULL, lookup_key TEXT NOT NULL, scope_id TEXT NOT NULL REFERENCES dev_memory_scopes(id), state TEXT NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS dev_memory_live_key ON dev_memory_documents(kind,lookup_key) WHERE state='live';
  CREATE TABLE IF NOT EXISTS dev_memory_operations (id TEXT PRIMARY KEY, digest TEXT NOT NULL, plan TEXT NOT NULL, state TEXT NOT NULL, result TEXT);`;

/**
 * Private domain storage in the same SQLite database and transaction boundary as local writer
 * sessions. Neither this class nor its SQL storage is exposed to module isolates.
 */
export class DevProjectMemory {
  private readonly storage: ISqlStorage;

  private readonly root: string;

  private readonly check: () => void;

  private readonly contentQuiescent: () => void;

  constructor(
    ...[storage, root, check, contentQuiescent]: [
      storage: ISqlStorage,
      root: string,
      check: () => void,
      contentQuiescent: () => void,
    ]
  ) {
    this.storage = storage;
    this.root = root;
    this.check = check;
    this.contentQuiescent = contentQuiescent;
    storage.sql.exec(MEMORY_SCHEMA_SQL);
    storage.transaction(() => {
      storage.sql.exec('INSERT OR IGNORE INTO dev_memory_state(id,root,active) VALUES(1,?,NULL)', root);
      storage.sql.exec('INSERT OR IGNORE INTO dev_memory_scopes(id,title) VALUES(\'common\',\'Common\')');
    });
    const state = storage.sql.exec<IMemoryState>('SELECT root,active FROM dev_memory_state WHERE id=1').toArray()[0];
    if (state?.root !== root) throw new DevProjectMemoryFailure(503, 'LOCAL_MEMORY_UNCERTAIN');
  }

  /** Shared content/icon entrypoints call this before reading or mutating their own domain. */
  assertQuiescent(): void {
    const state = this.storage.sql.exec<IMemoryState>('SELECT root,active FROM dev_memory_state WHERE id=1').toArray()[0];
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

  private fresh(kind: TProjectMemoryKind, key: string, body: object): IMemoryRow {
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

  private readNotesPayload(): { readonly notes: unknown } {
    const row = this.named('notes', 'notes/main');
    return {
      notes: row
        ? { ...memorySchemas.notes.parse(JSON.parse(row.body)), rev: row.rev, scopeId: row.scope_id, target: memoryTargetOf(row) }
        : null,
    };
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
    return {
      entries: rows.map((row) => ({ ...memorySchemas.journal.parse(JSON.parse(row.body)), target: memoryTargetOf(row), scopeId: row.scope_id })),
    };
  }

  private reads(command: TDevProjectMemoryCommand): unknown {
    if (command.action === 'readHomeMemory') {
      return {
        ...this.readNotesPayload(),
        ...this.readResourcesPayload(),
        ...this.readJournalPayload(command.input.journalLimit),
      };
    }
    if (command.action === 'readNotes') return this.readNotesPayload();
    if (command.action === 'listResources') return this.readResourcesPayload();
    if (command.action === 'readJournal') return this.readJournalPayload(command.input.limit);
    throw new DevProjectMemoryFailure(400, 'INVALID_REQUEST');
  }

  private planCreate(kind: TProjectMemoryKind, key: string, body: object): IMemoryPlan | TProjectMemoryResult {
    if (this.named(kind, key)) return memoryConflict();
    const row = this.fresh(kind, key, body);
    return { row, expected: null, result: { ok: true, target: memoryTargetOf(row), ...(kind === 'notes' ? { rev: 1 } : {}) } };
  }

  private planMutation(command: TDevProjectMemoryCommand, at: string): IMemoryPlan | TProjectMemoryResult {
    if (!('target' in command.input)) return memoryInvalid();
    const kind = command.action === 'unlinkResource'
      ? 'resource'
      : command.action === 'move' || command.action === 'delete'
        ? command.input.kind
        : 'notes';
    const held = this.row(kind, command.input.target);
    if (!held) return memoryConflict();
    const row = { ...held };
    if (command.action === 'delete' || command.action === 'unlinkResource') {
      row.state = 'tombstone';
      row.body = 'null';
    } else if (command.action === 'move') {
      row.scope_id = command.input.scopeId;
      row.access_version += 1;
    } else if (command.action === 'saveNotes' || command.action === 'editNotes') {
      const updated = applyNotesEdits(command, held, at);
      if (!updated.ok) return updated.result;
      row.rev += 1;
      row.body = updated.body;
    } else {
      return memoryInvalid();
    }
    return {
      row,
      expected: held,
      result: { ok: true, target: memoryTargetOf(row), ...(kind === 'notes' && row.state === 'live' ? { rev: row.rev } : {}) },
    };
  }

  private plan(command: TDevProjectMemoryCommand, resourceKey: string): IMemoryPlan | TProjectMemoryResult {
    const at = new Date().toISOString();
    if ('scopeId' in command.input && command.input.scopeId !== 'common') return memoryInvalid();
    if (command.action === 'createNotes') {
      return this.planCreate('notes', 'notes/main', { text: command.input.text.trim(), at, by: MEMORY_ACTOR.login });
    }
    if (command.action === 'linkResource') {
      if (command.input.link.kind !== 'web') return memoryInvalid();
      const url = new URL(command.input.link.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return memoryInvalid();
      return this.planCreate('resource', `resources/${resourceKey}`, {
        link: { kind: 'web', url: url.href },
        title: url.hostname,
        href: url.href,
        addedBy: MEMORY_ACTOR,
        addedAt: at,
      });
    }
    if (command.action === 'addJournal') {
      return this.planCreate('journal', `journal/${crypto.randomUUID()}`, { ...command.input, scopeId: undefined, at, by: MEMORY_ACTOR });
    }
    return this.planMutation(command, at);
  }

  private commitPlan(id: string, hash: string, plan: IMemoryPlan): void {
    this.storage.transaction(() => {
      this.check();
      this.contentQuiescent();
      const state = this.storage.sql.exec<IMemoryState>('SELECT root,active FROM dev_memory_state WHERE id=1').toArray()[0];
      if (state?.root !== this.root || state.active !== id) {
        throw new DevProjectMemoryFailure(503, 'LOCAL_MEMORY_UNCERTAIN');
      }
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
  }

  async command(raw: unknown): Promise<unknown> {
    const command = parseDevProjectMemoryCommand(raw);
    if (['readHomeMemory', 'readNotes', 'listResources', 'readJournal'].includes(command.action)) {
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
      this.commitPlan(id, hash, plan);
      return plan.result;
    } catch (error) {
      if (claimed) {
        try {
          this.storage.transaction(() => {
            this.storage.sql.exec('UPDATE dev_memory_state SET active=? WHERE id=1', id);
            this.storage.sql.exec('UPDATE dev_memory_operations SET state=\'uncertain\' WHERE id=?', id);
          });
        } catch {
          // safe: storage itself may be unavailable; no retry or compensating mutation is issued.
        }
        throw new DevProjectMemoryFailure(503, 'LOCAL_MEMORY_UNCERTAIN');
      }
      throw error;
    }
  }
}
