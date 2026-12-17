import { CallerFetchError } from '@mosetta/server-action/core';
import { createMemoryDatabase } from '@mosetta/testing';
import { describe, expect, it, vi } from 'vitest';
import { DocumentCollection } from '../src/db-kit';

interface INote {
  readonly id: string;
  readonly revision: number;
  readonly title: string;
  readonly tag?: string | null;
}

describe('DocumentCollection', () => {
  it('supports create, get, optimistic update, race 409, and conditional remove', async () => {
    using sqlite = createMemoryDatabase();
    const notes = new DocumentCollection<INote>(sqlite.asDatabase(), { table: 'notes' });

    const created = await notes.save('p1', { id: 'n1', revision: 0, title: 'v1' });
    expect(created).toEqual({ id: 'n1', revision: 1, title: 'v1' });
    expect(await notes.get('p1', 'n1')).toEqual(created);
    expect(await notes.get('p2', 'n1')).toBeNull();

    // Duplicate create with revision 0 fails with 409
    await expect(notes.save('p1', { id: 'n1', revision: 0, title: 'dup' })).rejects.toMatchObject({
      status: 409,
      code: 'DOCUMENT_CONFLICT',
    });

    // Two writers read revision 1: first wins (revision 2), second fails with 409 and does not overwrite
    const snapshot = (await notes.get('p1', 'n1'))!;
    const winner = await notes.save('p1', { ...snapshot, title: 'winner' });
    expect(winner.revision).toBe(2);
    await expect(notes.save('p1', { ...snapshot, title: 'stale' })).rejects.toMatchObject({
      status: 409,
      code: 'DOCUMENT_CONFLICT',
    });
    expect(await notes.get('p1', 'n1')).toEqual(winner);

    // Conditional remove with stale revision rejects with 409 and preserves the row
    await expect(notes.remove('p1', 'n1', 1)).rejects.toMatchObject({ status: 409 });
    expect(await notes.get('p1', 'n1')).toEqual(winner);

    // Conditional remove with matching revision deletes the row
    expect(await notes.remove('p1', 'n1', 2)).toBe(true);
    expect(await notes.get('p1', 'n1')).toBeNull();

    // Removing a non-existent row returns false (with or without expectedRevision)
    expect(await notes.remove('p1', 'n1', 2)).toBe(false);
    expect(await notes.remove('p1', 'missing')).toBe(false);

    // Unconditional remove deletes an existing row
    await notes.save('p1', { id: 'n2', revision: 0, title: 'temp' });
    expect(await notes.remove('p1', 'n2')).toBe(true);
    expect(await notes.get('p1', 'n2')).toBeNull();
  });

  it('fetches >1,000 IDs in a single SQL query via json_each without N+1 or bind-limit errors', async () => {
    using sqlite = createMemoryDatabase();
    const notes = new DocumentCollection<INote>(sqlite.asDatabase(), { table: 'bulk_notes' });

    // Seed 1,200 documents in p1 and 5 in p2 via a single batch after schema init
    await sqlite.asDatabase().migrate(notes.migrations);
    const total = 1200;
    const allIds: string[] = [];
    const statements = [];
    for (let i = 0; i < total; i += 1) {
      const id = `note-${String(i).padStart(4, '0')}`;
      allIds.push(id);
      const doc: INote = { id, revision: 1, title: `Note ${i}` };
      statements.push(
        sqlite.asDatabase()
          .prepare('INSERT INTO bulk_notes (project_id, id, revision, data_json) VALUES (?, ?, ?, ?)')
          .bind('p1', id, 1, JSON.stringify(doc)),
      );
    }
    statements.push(
      sqlite.asDatabase()
        .prepare('INSERT INTO bulk_notes (project_id, id, revision, data_json) VALUES (?, ?, ?, ?)')
        .bind('p2', 'note-0000', 1, JSON.stringify({ id: 'note-0000', revision: 1, title: 'Other project' })),
    );
    await sqlite.asDatabase().batch(statements);

    const querySpy = vi.spyOn(sqlite, 'query');
    const migrateSpy = vi.spyOn(sqlite, 'migrate');

    // Empty batch performs 0 queries
    expect(await notes.getMany('p1', [])).toEqual([]);
    expect(querySpy).toHaveBeenCalledTimes(0);

    // 1,200 requested IDs + 50 missing IDs = 1,250 entries in 1 SQL query
    const requested = [...allIds, ...Array.from({ length: 50 }, (_, i) => `missing-${i}`)];
    const found = await notes.getMany('p1', requested);
    expect(found).toHaveLength(total);
    expect(found[0]).toEqual({ id: 'note-0000', revision: 1, title: 'Note 0' });
    expect(found[total - 1]).toEqual({ id: 'note-1199', revision: 1, title: 'Note 1199' });
    expect(querySpy).toHaveBeenCalledTimes(1);
    expect(querySpy.mock.calls[0][0]).toContain('IN (SELECT value FROM json_each(?))');
    // Migration was already memoized for this sqlite instance
    expect(migrateSpy).toHaveBeenCalledTimes(0);
  });

  it('paginates list() with cursor, supports indexed extra columns, filters, and custom codecs', async () => {
    using sqlite = createMemoryDatabase();
    interface IWrapped {
      readonly payload: { readonly key: string; readonly rev: number; readonly label: string };
      readonly category: string | null;
    }
    const items = new DocumentCollection<IWrapped>(sqlite.asDatabase(), {
      table: 'custom_docs',
      migrationName: '@test/custom-v1',
      columns: { id: 'doc_key', revision: 'ver', data: 'body_json' },
      extraColumns: [{
        name: 'category',
        definition: 'TEXT',
        valueOf: (entry) => entry.category,
        indexed: true,
      }],
      idOf: (entry) => entry.payload.key,
      revisionOf: (entry) => entry.payload.rev,
      withRevision: (entry, rev) => ({ ...entry, payload: { ...entry.payload, rev } }),
      codec: {
        encode: (entry) => JSON.stringify(entry.payload),
        decode: (raw, row) => ({
          payload: JSON.parse(raw) as IWrapped['payload'],
          category: typeof row.category === 'string' ? row.category : null,
        }),
      },
      conflictError: { code: 'CUSTOM_CONFLICT', message: 'Custom conflict.' },
      unavailableError: { code: 'CUSTOM_DOWN', message: 'Custom down.' },
    });

    for (let i = 0; i < 11; i += 1) {
      await items.save('proj', {
        payload: { key: `k-${String(i).padStart(2, '0')}`, rev: 0, label: `Item ${i}` },
        category: i % 3 === 0 ? null : i % 2 === 0 ? 'even' : 'odd',
      });
    }

    // Full unpaginated list
    const all = await items.list('proj');
    expect(all.items).toHaveLength(11);
    expect(all.hasMore).toBe(false);
    expect(all.nextCursor).toBeNull();

    // Cursor-paginated list (zero OFFSET)
    const querySpy = vi.spyOn(sqlite, 'query');
    const walked: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await items.list('proj', { limit: 4, cursor });
      walked.push(...page.items.map((x) => x.payload.key));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(walked).toEqual(all.items.map((x) => x.payload.key));
    for (const [sql] of querySpy.mock.calls) {
      expect(sql.toUpperCase()).not.toContain('OFFSET');
    }

    // Filter on extra column (value and NULL)
    const evens = await items.list('proj', { where: { category: 'even' } });
    expect(evens.items.map((x) => x.payload.key)).toEqual(['k-02', 'k-04', 'k-08', 'k-10']);
    const nulls = await items.list('proj', { where: { category: null } });
    expect(nulls.items.map((x) => x.payload.key)).toEqual(['k-00', 'k-03', 'k-06', 'k-09']);

    // Unknown filter column rejects with 400
    await expect(items.list('proj', { where: { bogus: '1' } })).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_FILTER_COLUMN',
    });
  });

  it('validates schema identifiers, document identity, and maps closed-DB failures to 503', async () => {
    using sqlite = createMemoryDatabase();
    const db = sqlite.asDatabase();

    expect(() => new DocumentCollection(db, { table: 'bad; DROP TABLE x' })).toThrow(CallerFetchError);
    expect(() => new DocumentCollection(db, { table: 'ok', columns: { id: 'project_id' } })).toThrow(CallerFetchError);
    expect(() => new DocumentCollection(db, {
      table: 'ok',
      extraColumns: [{ name: 'id', definition: 'TEXT', valueOf: () => '' }],
    })).toThrow(CallerFetchError);
    expect(() => new DocumentCollection(db, {
      table: 'ok',
      extraColumns: [{ name: 'tag', definition: 'TEXT; DROP TABLE ok', valueOf: () => '' }],
    })).toThrow(CallerFetchError);

    const notes = new DocumentCollection<INote>(db, {
      table: 'guarded_notes',
      unavailableError: { code: 'NOTES_DOWN', message: 'Notes store unavailable.' },
    });
    await expect(notes.save('p1', { id: '', revision: 0, title: 'x' })).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_DOCUMENT_ID',
    });
    await expect(notes.save('p1', { id: 'n1', revision: -1, title: 'x' })).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_DOCUMENT_REVISION',
    });

    // Migrate memoizes across calls, and closed DB fails with 503
    const migrateSpy = vi.spyOn(sqlite, 'migrate');
    await notes.save('p1', { id: 'n1', revision: 0, title: 'ok' });
    await notes.get('p1', 'n1');
    await notes.list('p1');
    expect(migrateSpy).toHaveBeenCalledTimes(1);

    sqlite.close();
    await expect(notes.get('p1', 'n1')).rejects.toMatchObject({
      status: 503,
      code: 'NOTES_DOWN',
      message: 'Notes store unavailable.',
    });
  });
});
