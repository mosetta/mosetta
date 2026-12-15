// A site's memory as the editor's own code keeps it (packages/editor tiles/memory): notes and each
// person's conversations in the site's content, what it links and its journal in its own database —
// here a real SQLite (node:sqlite) and content in memory.
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CONVERSATIONS_KEPT, MemoryConversations, MemoryNotes, MemoryTasks, NOTES_MAX, RESOURCES_SEED_KEY, SiteMemory, TASK_KEY,
} from '../../../node_modules/@mosetta/editor/tiles/memory/memoryLogic';
import type { IMemoryDatabase, IMemoryDocuments } from '../../../node_modules/@mosetta/editor/tiles/memory/memoryLogic';
const CABINET_SEED_KEY = 'resources.seed.json';
const CABINET_TASK_KEY = 'task.json';

const owner = { id: 'u_octocat', via: 'github', login: 'octocat' };
const helper = { id: 'u_helper', via: 'github', login: 'helper' };

function documents() {
  const held = new Map<string, unknown>();
  const port: IMemoryDocuments = {
    read: (path) => Promise.resolve(held.has(path) ? JSON.parse(JSON.stringify(held.get(path))) as unknown : null),
    write: (path, json) => {
      held.set(path, JSON.parse(JSON.stringify(json)));
      return Promise.resolve();
    },
    delete: (path) => {
      held.delete(path);
      return Promise.resolve();
    },
  };
  return { held, port };
}

function database(): IMemoryDatabase & { applied: string[] } {
  const db = new DatabaseSync(':memory:');
  const applied: string[] = [];
  const statement = (sql: string, values: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    all: <T>() => Promise.resolve({ results: db.prepare(sql).all(...values as (string | number | null)[]) as T[] }),
    run: () => Promise.resolve(db.prepare(sql).run(...values as (string | number | null)[])),
  });
  return {
    applied,
    prepare: (sql) => statement(sql),
    migrate: (steps) => {
      for (const step of steps) {
        if (applied.includes(step.name)) continue;
        db.exec(step.sql);
        applied.push(step.name);
      }
      return Promise.resolve(applied);
    },
  };
}

beforeEach(() => SiteMemory.forgetSchema());

describe('a site\'s notes, as the editor keeps them', () => {
  it('written over the revision read; a newer write wins and comes back; too long is refused', async () => {
    const { port, held } = documents();
    expect(await MemoryNotes.read(port)).toEqual({ text: '', rev: 0, at: null, by: null });
    const first = await MemoryNotes.write({ documents: port, text: '  A shop of stickers.  \r\n', by: 'Octocat', rev: 0, now: new Date('2026-11-10T10:00:00Z') });
    expect(first).toEqual({ ok: true, notes: { text: 'A shop of stickers.', rev: 1, at: '2026-11-10T10:00:00.000Z', by: 'Octocat' } });
    expect(held.get('notes.json'), 'the format the platform kept them in').toMatchObject({ text: 'A shop of stickers.', rev: 1 });
    const stale = await MemoryNotes.write({ documents: port, text: 'mine', by: 'helper', rev: 0 });
    expect(stale).toMatchObject({ ok: false, code: 'CONFLICT', notes: { rev: 1, by: 'Octocat' } });
    expect(await MemoryNotes.write({ documents: port, text: 'x'.repeat(NOTES_MAX + 1), by: 'Octocat', rev: 1 })).toMatchObject({ ok: false, code: 'TOO_LONG' });
  });
});

describe('the notes as an assistant edits them', () => {
  const held = { text: 'A shop of stickers.\nTone: warm.', rev: 3, at: null, by: null };

  it('exact replacements, a line added, or the whole text by the revision read', () => {
    expect(MemoryNotes.edit(held, { edits: [{ old: 'warm', new: 'warm, short' }], append: 'Ships to the EU.' }))
      .toEqual({ text: 'A shop of stickers.\nTone: warm, short.\nShips to the EU.' });
    expect(MemoryNotes.edit({ ...held, text: '' }, { append: 'First line.' })).toEqual({ text: 'First line.' });
    expect(MemoryNotes.edit(held, { text: 'All new.', rev: 3 })).toEqual({ text: 'All new.' });
  });

  it('refuses what it cannot do exactly, in words the assistant acts on', () => {
    expect(MemoryNotes.edit(held, {})).toEqual({ refused: 'give edits, append or text' });
    expect(MemoryNotes.edit(held, { text: 'x', append: 'y' })).toMatchObject({ refused: expect.stringContaining('give it alone') });
    expect(MemoryNotes.edit(held, { text: 'x', rev: 2 })).toMatchObject({ refused: expect.stringContaining('changed since rev 2 (now 3)') });
    expect(MemoryNotes.edit(held, { edits: [{ old: 'blue', new: 'red' }] })).toMatchObject({ refused: expect.stringContaining('not in the notes') });
    expect(MemoryNotes.edit({ ...held, text: 'a a' }, { edits: [{ old: 'a', new: 'b' }] })).toMatchObject({ refused: expect.stringContaining('more than once') });
  });
});

describe('a person\'s conversations, as the editor keeps them', () => {
  it('each person\'s own, the newest first; past fifty the oldest go, their files too', async () => {
    const { port, held } = documents();
    const state = { items: [{ said: 'hi' }], history: [{ role: 'user', content: 'hi' }] };
    await MemoryConversations.keep({ documents: port, person: owner, id: 'aaaaaaaa-1', title: '  First   talk ', state, now: new Date('2026-11-10T10:00:00Z') });
    await MemoryConversations.keep({ documents: port, person: owner, id: 'aaaaaaaa-2', title: '', state, now: new Date('2026-11-10T11:00:00Z') });
    expect((await MemoryConversations.list(port, owner)).map((c) => [c.id, c.title])).toEqual([['aaaaaaaa-2', 'A conversation'], ['aaaaaaaa-1', 'First talk']]);
    expect(await MemoryConversations.list(port, helper), 'nobody else\'s').toEqual([]);
    expect((await MemoryConversations.read(port, owner, 'aaaaaaaa-1'))?.state).toEqual(state);
    expect(await MemoryConversations.read(port, helper, 'aaaaaaaa-1')).toBeNull();
    expect((await MemoryConversations.remove(port, owner, 'aaaaaaaa-1')).map((c) => c.id)).toEqual(['aaaaaaaa-2']);
    for (let i = 0; i < CONVERSATIONS_KEPT + 2; i++) await MemoryConversations.keep({ documents: port, person: owner, id: `bbbbbbbb-${i}`, title: `t${i}`, state });
    expect((await MemoryConversations.list(port, owner)).length).toBe(CONVERSATIONS_KEPT);
    expect(held.has('conversations/u_octocat/aaaaaaaa-2.json'), 'the oldest gone with its file').toBe(false);
    expect(await MemoryConversations.keep({ documents: port, person: owner, id: 'cccccccc-1', title: 't', state: { items: ['x'.repeat(5 * 1024 * 1024)], history: [] } })).toMatchObject({ ok: false, code: 'TOO_LARGE' });
  });
});

describe('what a site links, and its journal — its own database', () => {
  it('links an address or a repository as the person; only the linker unlinks; a bad link is refused', async () => {
    const { port } = documents();
    const memory = new SiteMemory(database(), port);
    expect(await memory.link(owner, { kind: 'web', url: 'acme.com' }, new Date('2026-11-10T10:00:00Z'))).toMatchObject({ ok: true, resources: [{ id: 'web:https://acme.com/', title: 'acme.com', href: 'https://acme.com/', removable: true }] });
    const repo = await memory.link(helper, { kind: 'github', fullName: 'Helper/acme-site', installationId: 7 }, new Date('2026-11-10T11:00:00Z'));
    expect(repo.ok && repo.resources.map((r) => [r.id, r.addedBy.login, r.removable])).toEqual([['web:https://acme.com/', 'octocat', false], ['github:helper/acme-site', 'helper', true]]);
    expect(await memory.link(owner, { kind: 'web', url: 'javascript:alert(1)' })).toMatchObject({ ok: false, code: 'BAD_LINK' });
    expect(await memory.unlink(owner, 'github:helper/acme-site')).toMatchObject({ ok: false, code: 'NOT_THEIRS' });
    expect(await memory.unlink(helper, 'github:helper/acme-site')).toMatchObject({ ok: true });
    expect(await memory.unlink(helper, 'github:helper/acme-site')).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('what moving the site in left in its content is taken in once — the same name the cabinet writes', async () => {
    expect(CABINET_SEED_KEY).toBe(RESOURCES_SEED_KEY);
    const { port, held } = documents();
    held.set(RESOURCES_SEED_KEY, [{ id: 'web:https://acme.com/', link: { kind: 'web', url: 'https://acme.com/' }, title: 'acme.com', addedBy: owner, addedAt: '2026-11-10T09:00:00.000Z' }]);
    const memory = new SiteMemory(database(), port);
    expect((await memory.resources(owner)).map((r) => r.id)).toEqual(['web:https://acme.com/']);
    expect(held.has(RESOURCES_SEED_KEY), 'taken in, gone').toBe(false);
    expect((await memory.resources(owner)).length).toBe(1);
  });

  it('a task left for the assistant is handed to the person it was left for, once — under the name the cabinet writes it', async () => {
    expect(CABINET_TASK_KEY).toBe(TASK_KEY);
    const { port, held } = documents();
    expect(await MemoryTasks.take(port, owner), 'nothing waits').toBeNull();
    held.set(TASK_KEY, { by: 'u_octocat', task: 'I am moving my site to mosetta…', from: 'https://acme.com/', at: '2026-11-10T09:00:00.000Z' });
    expect(await MemoryTasks.take(port, helper), 'not theirs').toBeNull();
    expect(await MemoryTasks.take(port, { ...helper, login: 'octocat' }), 'nor a namesake\'s: the id says whose').toBeNull();
    expect(held.has(TASK_KEY), 'it waits on').toBe(true);
    expect(await MemoryTasks.take(port, owner)).toEqual({ task: 'I am moving my site to mosetta…', from: 'https://acme.com/' });
    expect(held.has(TASK_KEY), 'taken, gone').toBe(false);
    expect(await MemoryTasks.take(port, owner), 'once').toBeNull();
    held.set(TASK_KEY, { by: 'u_octocat', task: 'A new site', from: null });
    expect(await MemoryTasks.take(port, owner)).toEqual({ task: 'A new site', from: null });
    held.set(TASK_KEY, { by: 'u_octocat', task: '  ' });
    expect(await MemoryTasks.take(port, owner), 'no words — no task').toBeNull();
    // a task that cannot be taken off the site is not handed over
    held.set(TASK_KEY, { by: 'u_octocat', task: 'A new site' });
    await expect(MemoryTasks.take({ ...port, delete: () => Promise.reject(new Error('the store is away')) }, owner)).rejects.toThrow(/away/);
    expect(held.has(TASK_KEY)).toBe(true);
  });

  it('the journal: written as the person, read newest first; the same entry written twice is kept once', async () => {
    const db = database();
    const memory = new SiteMemory(db, documents().port);
    await memory.write({ at: '2026-11-10T10:00:00.000Z', by: owner, source: 'assistant', action: 'publish_page', summary: 'published the page home' });
    await memory.write({ at: '2026-11-10T11:00:00.000Z', by: helper, source: 'editor', action: 'release_code', summary: 'released the site\'s blocks 0.0.2' });
    expect((await memory.journal(10)).map((e) => [e.by.login, e.summary])).toEqual([['helper', 'released the site\'s blocks 0.0.2'], ['octocat', 'published the page home']]);
    await memory.write({ at: '2026-11-10T10:00:00.000Z', by: owner, source: 'assistant', action: 'publish_page', summary: 'published the page home' });
    expect((await memory.journal(10)).length).toBe(2);
    expect(db.applied, 'the schema once').toEqual(['mosetta-editor/0001-memory', 'mosetta-editor/0002-linked-by-id']);
  });
});
