import { describe, expect, it } from 'vitest';
import { ProjectAccess } from '@mosetta/server-action/access';
import { ServerActionToken } from '@mosetta/server-action/core';
import {
  DATABASE_TOKEN,
  defineServerSide,
  DiInject,
  DiServerAction,
  SECRETS_TOKEN,
  ServerAction,
} from '@mosetta/server-action/server';
import type {
  ICreateSchema,
  IDatabase,
  IMigration,
  ISecrets,
  IServerActionAccess,
  IServerActionPayload,
} from '@mosetta/server-action/server';
import {
  anonymousCaller,
  authenticatedCaller,
  createActionTestEnv,
  createMemoryDatabase,
  invokeAction,
  TestingError,
} from '../src/testing';

interface INoteInput {
  readonly id: string;
  readonly title: string;
}

interface INoteOutput {
  readonly id: string;
  readonly title: string;
  readonly tag: string | null;
  readonly secretSet: boolean;
}

const saveNoteToken = new ServerActionToken<INoteInput, INoteOutput>({ actionName: 'saveNote' });
const readNotesToken = new ServerActionToken<Record<string, never>, { readonly notes: readonly { id: string; title: string }[] }>({
  actionName: 'readNotes',
});

const NOTE_MIGRATIONS: readonly IMigration[] = [
  {
    name: '001_notes',
    sql: 'CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, title TEXT NOT NULL);',
  },
];

@DiServerAction(saveNoteToken, { description: 'Save a note' })
class SaveNoteAction extends ServerAction<INoteInput, INoteOutput> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets,
  ) {
    super();
  }

  authorize({ caller, request }: IServerActionAccess<INoteInput>): boolean {
    if (!caller) return false;
    const access = ProjectAccess.of(request);
    return access ? access.can(caller, 'notes.write', 'common') : true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      id: builder.string().min(1),
      title: builder.string().min(1).max(80),
    });
  }

  async action({ input, block }: IServerActionPayload<INoteInput>): Promise<INoteOutput> {
    const row = await this.db
      .prepare('INSERT INTO notes (id, title) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title RETURNING id, title')
      .bind(input.id, input.title)
      .first<{ id: string; title: string }>();
    const secret = await this.secrets.get('API_TOKEN');
    const tag = typeof block?.settings.tag === 'string' ? block.settings.tag : null;
    return {
      id: row?.id ?? input.id,
      title: row?.title ?? input.title,
      tag,
      secretSet: Boolean(secret),
    };
  }
}

@DiServerAction(readNotesToken, { description: 'List notes', readOnly: true })
class ReadNotesAction extends ServerAction<Record<string, never>, { readonly notes: readonly { id: string; title: string }[] }> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) {
    super();
  }

  authorize(): boolean {
    return true;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<{ readonly notes: readonly { id: string; title: string }[] }> {
    const { results } = await this.db
      .prepare('SELECT id, title FROM notes ORDER BY id ASC')
      .all<{ id: string; title: string }>();
    return { notes: results };
  }
}

const notesServer = defineServerSide({ services: [SaveNoteAction, ReadNotesAction] });

describe('@mosetta/testing SqliteMemoryDatabase', () => {
  it('supports migrations, RETURNING, foreign keys, and atomic batch rollback', async () => {
    const sqlite = createMemoryDatabase();
    const db = sqlite.asDatabase();
    try {
      const firstRun = await db.migrate([
        {
          name: '001_schema',
          sql: `
            CREATE TABLE owners (id TEXT PRIMARY KEY);
            CREATE TABLE items (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owners(id), active INTEGER NOT NULL);
          `,
        },
      ]);
      expect(firstRun.applied).toEqual(['001_schema']);
      expect((await db.migrate([{ name: '001_schema', sql: 'SELECT 1' }])).applied).toEqual([]);

      await db.prepare('INSERT INTO owners (id) VALUES (?)').bind('o1').run();
      const inserted = await db
        .prepare('INSERT INTO items (id, owner_id, active) VALUES (?, ?, ?) RETURNING id, active')
        .bind('i1', 'o1', true)
        .first<{ id: string; active: number }>();
      expect(inserted).toEqual({ id: 'i1', active: 1 });

      // Atomic rollback on FK violation inside batch
      await expect(
        db.batch([
          db.prepare('INSERT INTO items (id, owner_id, active) VALUES (?, ?, ?)').bind('i2', 'o1', false),
          db.prepare('INSERT INTO items (id, owner_id, active) VALUES (?, ?, ?)').bind('i3', 'missing-owner', true),
        ]),
      ).rejects.toThrow();

      const all = await db.prepare('SELECT id FROM items ORDER BY id ASC').all<{ id: string }>();
      expect(all.results).toEqual([{ id: 'i1' }]);
    } finally {
      sqlite.close();
    }

    await expect(sqlite.query('SELECT 1')).rejects.toBeInstanceOf(TestingError);
  });
});

describe('@mosetta/testing createActionTestEnv & invokeAction', () => {
  it('runs real SQLite queries, secrets, block settings, validation, and authorization', async () => {
    const env = await createActionTestEnv(notesServer, {
      migrations: NOTE_MIGRATIONS,
      secrets: { API_TOKEN: 's3cr3t' },
      block: { settings: { tag: 'featured' } },
      projectAccess: { projectId: 'proj-1', scopeIds: ['common'] },
    });

    try {
      // Anonymous caller -> 401
      const unauth = await env.invoke(saveNoteToken, { id: 'n1', title: 'Hello' }, { caller: anonymousCaller() });
      expect(unauth.ok).toBe(false);
      expect(unauth.status).toBe(401);

      // Authenticated caller without required permission -> 403
      const forbidden = await env.invoke(
        saveNoteToken,
        { id: 'n1', title: 'Hello' },
        { caller: authenticatedCaller({ projectId: 'proj-1', permissions: ['notes.read'] }) },
      );
      expect(forbidden.ok).toBe(false);
      expect(forbidden.status).toBe(403);

      // Invalid input -> 400
      const editor = authenticatedCaller({ projectId: 'proj-1', permissions: ['notes.write'] });
      const invalid = await env.invoke(saveNoteToken, { id: '', title: '' }, { caller: editor });
      expect(invalid.ok).toBe(false);
      expect(invalid.status).toBe(400);

      // Authorized save -> persists to SQLite and reads secret + block settings
      const saved = await env.invoke(saveNoteToken, { id: 'n1', title: 'First note' }, { caller: editor });
      expect(saved.ok).toBe(true);
      expect(saved.status).toBe(200);
      expect(saved.data).toEqual({ id: 'n1', title: 'First note', tag: 'featured', secretSet: true });

      // Remove secret and verify live update
      env.setSecret('API_TOKEN', null);
      const updated = await env.invoke(saveNoteToken, { id: 'n1', title: 'Updated note' }, { caller: editor });
      expect(updated.data).toEqual({ id: 'n1', title: 'Updated note', tag: 'featured', secretSet: false });

      // Read back via second action and direct DB handle
      const listed = await env.invoke(readNotesToken, {});
      expect(listed.data).toEqual({ notes: [{ id: 'n1', title: 'Updated note' }] });

      const directRow = await env.db.prepare('SELECT title FROM notes WHERE id = ?').bind('n1').first<{ title: string }>();
      expect(directRow?.title).toBe('Updated note');

      const desc = await env.describe();
      expect(desc.actions.map((a) => a.name).sort()).toEqual(['readNotes', 'saveNote']);
    } finally {
      env.dispose();
    }
  });

  it('supports one-shot invokeAction and missing-database refusal (503)', async () => {
    const res = await invokeAction({
      serverSide: notesServer,
      action: readNotesToken,
      input: {},
      migrations: NOTE_MIGRATIONS,
    });
    expect(res.ok).toBe(true);
    expect(res.data).toEqual({ notes: [] });

    const noDb = await invokeAction({
      serverSide: notesServer,
      action: readNotesToken,
      input: {},
      database: null,
    });
    expect(noDb.ok).toBe(false);
    expect(noDb.status).toBe(500);
  });
});
