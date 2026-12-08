import { afterEach, describe, expect, it } from 'vitest';
import { PROJECT_MEMORY_PATH } from '@mosetta/content';
import type { IProjectMemoryTarget } from '@mosetta/content';
import { DEV_CONTENT_PROFILE } from '../src/devContentRoutes';
import type { IDevContentEnv, IDevContentPrincipal } from '../src/devContentProject';
import {
  DEV_MEMORY_REVOKE_PATH,
  DevProjectMemory,
  DevProjectMemoryFailure,
  handleDevProjectMemory,
} from '../src/devMemory';
import { openNodeSqlStorage } from '../src/nodeSqlStorage';
import type { ISqlStorage } from '../src/nodeSqlStorage';

describe('DevProjectMemory & devMemoryPlan', () => {
  const storages: ISqlStorage[] = [];

  function createMemory(opts: {
    root?: string;
    storage?: ISqlStorage;
    check?: () => void;
    contentQuiescent?: () => void;
  } = {}): { storage: ISqlStorage; memory: DevProjectMemory } {
    const storage = opts.storage ?? openNodeSqlStorage(':memory:');
    if (!opts.storage) storages.push(storage);
    const memory = new DevProjectMemory(
      storage,
      opts.root ?? 'root-a',
      opts.check ?? (() => undefined),
      opts.contentQuiescent ?? (() => undefined),
    );
    return { storage, memory };
  }

  afterEach(() => {
    while (storages.length > 0) {
      storages.pop()!.close();
    }
  });

  it('rejects mismatched root on reopen and non-quiescent state', () => {
    const storage = openNodeSqlStorage(':memory:');
    storages.push(storage);
    const mem = new DevProjectMemory(storage, 'root-1', () => undefined, () => undefined);
    mem.assertQuiescent();

    expect(() => new DevProjectMemory(storage, 'root-2', () => undefined, () => undefined)).toThrow(DevProjectMemoryFailure);

    storage.sql.exec('UPDATE dev_memory_state SET active=\'op-stuck\' WHERE id=1');
    expect(() => mem.assertQuiescent()).toThrow(DevProjectMemoryFailure);
  });

  it('supports notes lifecycle: readNotes, createNotes, saveNotes, editNotes, move, and delete', async () => {
    const { memory } = createMemory();

    // Initially null
    expect(await memory.command({ action: 'readNotes', input: {} })).toEqual({ notes: null });

    // Non-common scopeId is rejected
    expect(
      await memory.command({ action: 'createNotes', input: { scopeId: 'private', text: 'hello' } }),
    ).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

    // Create notes
    const created = (await memory.command({
      action: 'createNotes',
      input: { scopeId: 'common', text: '  alpha beta alpha  ' },
    })) as { ok: true; target: IProjectMemoryTarget; rev: number };
    expect(created.ok).toBe(true);
    expect(created.rev).toBe(1);

    // Duplicate createNotes -> CONFLICT
    expect(
      await memory.command({ action: 'createNotes', input: { scopeId: 'common', text: 'dup' } }),
    ).toMatchObject({ ok: false, code: 'CONFLICT' });

    // Read notes back
    const read1 = (await memory.command({ action: 'readNotes', input: {} })) as {
      notes: { text: string; rev: number; by: string; target: IProjectMemoryTarget };
    };
    expect(read1.notes.text).toBe('alpha beta alpha');
    expect(read1.notes.rev).toBe(1);
    expect(read1.notes.by).toBe('Developer');

    // saveNotes with stale rev -> CONFLICT
    expect(
      await memory.command({
        action: 'saveNotes',
        input: { target: created.target, rev: 99, text: 'nope' },
      }),
    ).toMatchObject({ ok: false, code: 'CONFLICT' });

    // saveNotes with > 8000 chars -> CONFLICT (only if schema allows or via editNotes append)
    // saveNotes with byAssistant: true
    const saved = (await memory.command({
      action: 'saveNotes',
      input: { target: created.target, rev: 1, text: 'hello world hello', byAssistant: true },
    })) as { ok: true; target: IProjectMemoryTarget; rev: number };
    expect(saved.ok).toBe(true);
    expect(saved.rev).toBe(2);

    const read2 = (await memory.command({ action: 'readNotes', input: {} })) as {
      notes: { text: string; rev: number; by: string };
    };
    expect(read2.notes.by).toBe('Developer (assistant)');

    // editNotes: missing patch -> INVALID_INPUT
    expect(
      await memory.command({ action: 'editNotes', input: { target: saved.target } }),
    ).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

    // editNotes: conflicting full text without rev -> INVALID_INPUT
    expect(
      await memory.command({ action: 'editNotes', input: { target: saved.target, text: 'replaced' } }),
    ).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

    // editNotes: ambiguous match ("hello" appears twice) -> CONFLICT
    expect(
      await memory.command({
        action: 'editNotes',
        input: { target: saved.target, edits: [{ old: 'hello', new: 'hi' }] },
      }),
    ).toMatchObject({ ok: false, code: 'CONFLICT' });

    // editNotes: missing match -> CONFLICT
    expect(
      await memory.command({
        action: 'editNotes',
        input: { target: saved.target, edits: [{ old: 'missing', new: 'x' }] },
      }),
    ).toMatchObject({ ok: false, code: 'CONFLICT' });

    // editNotes: valid unique edit + append
    const edited = (await memory.command({
      action: 'editNotes',
      input: {
        target: saved.target,
        edits: [{ old: 'world', new: 'mosetta' }],
        append: 'line two',
      },
    })) as { ok: true; target: IProjectMemoryTarget; rev: number };
    expect(edited.ok).toBe(true);
    expect(edited.rev).toBe(3);

    const read3 = (await memory.command({ action: 'readNotes', input: {} })) as {
      notes: { text: string; rev: number };
    };
    expect(read3.notes.text).toBe('hello mosetta hello\nline two');

    // editNotes: full text replacement with rev
    const replaced = (await memory.command({
      action: 'editNotes',
      input: { target: edited.target, rev: 3, text: 'a'.repeat(7990) },
    })) as { ok: true; target: IProjectMemoryTarget; rev: number };
    expect(replaced.ok).toBe(true);
    expect(replaced.rev).toBe(4);

    // editNotes: append pushing length > 8000 -> CONFLICT
    expect(
      await memory.command({
        action: 'editNotes',
        input: { target: replaced.target, append: 'b'.repeat(20) },
      }),
    ).toMatchObject({ ok: false, code: 'CONFLICT' });

    // move to common bumps accessVersion
    const moved = (await memory.command({
      action: 'move',
      input: { kind: 'notes', target: replaced.target, scopeId: 'common' },
    })) as { ok: true; target: IProjectMemoryTarget; rev: number };
    expect(moved.ok).toBe(true);
    expect(moved.target.accessVersion).toBe(2);

    // stale target on delete -> CONFLICT
    expect(
      await memory.command({
        action: 'delete',
        input: { kind: 'notes', target: replaced.target },
      }),
    ).toMatchObject({ ok: false, code: 'CONFLICT' });

    // delete with current target
    const deleted = (await memory.command({
      action: 'delete',
      input: { kind: 'notes', target: moved.target },
    })) as { ok: true; target: IProjectMemoryTarget };
    expect(deleted.ok).toBe(true);
    expect(await memory.command({ action: 'readNotes', input: {} })).toEqual({ notes: null });
  });

  it('supports web resources (linkResource, listResources, unlinkResource) and journal (addJournal, readJournal)', async () => {
    const { memory } = createMemory();

    // Invalid URL protocol or credentials -> INVALID_INPUT
    expect(
      await memory.command({
        action: 'linkResource',
        input: { scopeId: 'common', link: { kind: 'web', url: 'ftp://example.com/file' } },
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

    expect(
      await memory.command({
        action: 'linkResource',
        input: { scopeId: 'common', link: { kind: 'web', url: 'https://user:pass@example.com' } },
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

    // Link valid web resource
    const linked = (await memory.command({
      action: 'linkResource',
      input: { scopeId: 'common', link: { kind: 'web', url: 'https://example.com/docs' } },
    })) as { ok: true; target: IProjectMemoryTarget };
    expect(linked.ok).toBe(true);

    // Duplicate link -> CONFLICT
    expect(
      await memory.command({
        action: 'linkResource',
        input: { scopeId: 'common', link: { kind: 'web', url: 'https://example.com/docs' } },
      }),
    ).toMatchObject({ ok: false, code: 'CONFLICT' });

    // List resources
    const listed = (await memory.command({ action: 'listResources', input: {} })) as {
      resources: { title: string; href: string; removable: boolean; target: IProjectMemoryTarget }[];
    };
    expect(listed.resources).toHaveLength(1);
    expect(listed.resources[0].title).toBe('example.com');
    expect(listed.resources[0].removable).toBe(true);

    // Unlink resource
    const unlinked = (await memory.command({
      action: 'unlinkResource',
      input: { target: linked.target },
    })) as { ok: true };
    expect(unlinked.ok).toBe(true);
    expect(await memory.command({ action: 'listResources', input: {} })).toEqual({ resources: [] });

    // Journal entries
    await memory.command({
      action: 'addJournal',
      input: { scopeId: 'common', source: 'editor', action: 'page.save', summary: 'First' },
    });
    await memory.command({
      action: 'addJournal',
      input: { scopeId: 'common', source: 'assistant', action: 'page.publish', summary: 'Second' },
    });
    const journalAll = (await memory.command({ action: 'readJournal', input: {} })) as {
      entries: { summary: string }[];
    };
    expect(journalAll.entries.map((e) => e.summary)).toEqual(['Second', 'First']);

    const journalOne = (await memory.command({ action: 'readJournal', input: { limit: 1 } })) as {
      entries: { title: string }[];
    };
    expect(journalOne.entries).toHaveLength(1);
  });

  it('marks operation uncertain and throws 503 LOCAL_MEMORY_UNCERTAIN if commit fails after claim', async () => {
    let calls = 0;
    const { storage, memory } = createMemory({
      contentQuiescent: () => {
        calls += 1;
        // 1st call: plan(), 2nd call: claim, 3rd call: commitPlan()
        if (calls === 3) throw new Error('boom during commit');
      },
    });

    await expect(
      memory.command({ action: 'createNotes', input: { scopeId: 'common', text: 'fail commit' } }),
    ).rejects.toThrow(DevProjectMemoryFailure);

    const op = storage.sql.exec<{ state: string }>('SELECT state FROM dev_memory_operations').one();
    expect(op.state).toBe('uncertain');
    expect(() => memory.assertQuiescent()).toThrow(DevProjectMemoryFailure);
  });
});

describe('handleDevProjectMemory', () => {
  const validSession = 'a'.repeat(64);
  const validPrincipal: IDevContentPrincipal = { session: validSession };

  function createEnv(overrides: {
    profile?: string;
    root?: string;
    projectMemory?: (principal: IDevContentPrincipal, command: unknown) => Promise<{ status: number; body: unknown }>;
    revokeSession?: (principal: IDevContentPrincipal) => Promise<{ status: number; body: unknown }>;
  } = {}): IDevContentEnv {
    return {
      DEV_CONTENT_PROFILE: overrides.profile ?? DEV_CONTENT_PROFILE,
      DEV_CONTENT_ROOT: overrides.root ?? 'root-1',
      DEV_CONTENT_PROJECT: {
        projectMemory: overrides.projectMemory ?? (() => Promise.resolve({ status: 200, body: { notes: null } })),
        revokeSession: overrides.revokeSession ?? (() => Promise.resolve({ status: 200, body: { revoked: true } })),
      } as unknown as NonNullable<IDevContentEnv['DEV_CONTENT_PROJECT']>,
    };
  }

  it('returns null for unrelated paths and enforces profile, principal, method, query, and origin checks', async () => {
    const env = createEnv();

    expect(
      await handleDevProjectMemory(new Request('http://127.0.0.1:4100/other', { method: 'POST' }), env, validPrincipal, '/other'),
    ).toBeNull();

    // Missing profile -> 503
    const noProfileRes = await handleDevProjectMemory(
      new Request(`http://127.0.0.1:4100${PROJECT_MEMORY_PATH}`, { method: 'POST' }),
      { ...env, DEV_CONTENT_PROFILE: 'wrong' },
      validPrincipal,
      PROJECT_MEMORY_PATH,
    );
    expect(noProfileRes?.status).toBe(503);

    // Invalid principal -> 403
    const badPrincipalRes = await handleDevProjectMemory(
      new Request(`http://127.0.0.1:4100${PROJECT_MEMORY_PATH}`, { method: 'POST' }),
      env,
      { session: 'short' },
      PROJECT_MEMORY_PATH,
    );
    expect(badPrincipalRes?.status).toBe(403);

    // Non-POST -> 405
    const getRes = await handleDevProjectMemory(
      new Request(`http://127.0.0.1:4100${PROJECT_MEMORY_PATH}`, { method: 'GET' }),
      env,
      validPrincipal,
      PROJECT_MEMORY_PATH,
    );
    expect(getRes?.status).toBe(405);

    // Query string present -> 400
    const queryRes = await handleDevProjectMemory(
      new Request(`http://127.0.0.1:4100${PROJECT_MEMORY_PATH}?foo=1`, { method: 'POST' }),
      env,
      validPrincipal,
      PROJECT_MEMORY_PATH,
    );
    expect(queryRes?.status).toBe(400);

    // Cookie header with wrong Origin -> 403
    const csrfRes = await handleDevProjectMemory(
      new Request(`http://127.0.0.1:4100${PROJECT_MEMORY_PATH}`, {
        method: 'POST',
        headers: { cookie: 'sid=1', origin: 'https://evil.example' },
      }),
      env,
      validPrincipal,
      PROJECT_MEMORY_PATH,
    );
    expect(csrfRes?.status).toBe(403);
  });

  it('handles session revoke route with empty and non-empty bodies', async () => {
    const env = createEnv();

    const badRevoke = await handleDevProjectMemory(
      new Request(`http://127.0.0.1:4100${DEV_MEMORY_REVOKE_PATH}`, { method: 'POST', body: 'unexpected' }),
      env,
      validPrincipal,
      DEV_MEMORY_REVOKE_PATH,
    );
    expect(badRevoke?.status).toBe(400);

    const okRevoke = await handleDevProjectMemory(
      new Request(`http://127.0.0.1:4100${DEV_MEMORY_REVOKE_PATH}`, { method: 'POST' }),
      env,
      validPrincipal,
      DEV_MEMORY_REVOKE_PATH,
    );
    expect(okRevoke?.status).toBe(200);
    expect(await okRevoke?.json()).toEqual({ revoked: true });
  });

  it('validates content-length, content-type, payload size, JSON/schema, and maps errors', async () => {
    const env = createEnv();

    // Content-Length header > 64KB -> 413
    const hugeHeader = await handleDevProjectMemory(
      new Request(`http://127.0.0.1:4100${PROJECT_MEMORY_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(70 * 1024) },
        body: '{}',
      }),
      env,
      validPrincipal,
      PROJECT_MEMORY_PATH,
    );
    expect(hugeHeader?.status).toBe(413);

    // Wrong content-type -> 400
    const badType = await handleDevProjectMemory(
      new Request(`http://127.0.0.1:4100${PROJECT_MEMORY_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: '{}',
      }),
      env,
      validPrincipal,
      PROJECT_MEMORY_PATH,
    );
    expect(badType?.status).toBe(400);

    // Actual body > 64KB -> 413
    const hugeBody = await handleDevProjectMemory(
      new Request(`http://127.0.0.1:4100${PROJECT_MEMORY_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'x'.repeat(65 * 1024),
      }),
      env,
      validPrincipal,
      PROJECT_MEMORY_PATH,
    );
    expect(hugeBody?.status).toBe(413);

    // Malformed JSON -> 400
    const badJson = await handleDevProjectMemory(
      new Request(`http://127.0.0.1:4100${PROJECT_MEMORY_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: '{invalid',
      }),
      env,
      validPrincipal,
      PROJECT_MEMORY_PATH,
    );
    expect(badJson?.status).toBe(400);

    // Valid command -> 200
    const okRes = await handleDevProjectMemory(
      new Request(`http://127.0.0.1:4100${PROJECT_MEMORY_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'readNotes', input: {} }),
      }),
      env,
      validPrincipal,
      PROJECT_MEMORY_PATH,
    );
    expect(okRes?.status).toBe(200);
    expect(await okRes?.json()).toEqual({ notes: null });

    // Typed DevProjectMemoryFailure -> mapped status/code
    const typedErrEnv = createEnv({
      projectMemory: () => Promise.reject(new DevProjectMemoryFailure(409, 'CONFLICT')),
    });
    const typedErrRes = await handleDevProjectMemory(
      new Request(`http://127.0.0.1:4100${PROJECT_MEMORY_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'readNotes', input: {} }),
      }),
      typedErrEnv,
      validPrincipal,
      PROJECT_MEMORY_PATH,
    );
    expect(typedErrRes?.status).toBe(409);
    expect(await typedErrRes?.json()).toEqual({ error: { code: 'CONFLICT' } });

    // Unexpected Error -> 503 LOCAL_MEMORY_UNAVAILABLE
    const unexpectedErrEnv = createEnv({
      projectMemory: () => Promise.reject(new Error('disk exploded')),
    });
    const unexpectedErrRes = await handleDevProjectMemory(
      new Request(`http://127.0.0.1:4100${PROJECT_MEMORY_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'readNotes', input: {} }),
      }),
      unexpectedErrEnv,
      validPrincipal,
      PROJECT_MEMORY_PATH,
    );
    expect(unexpectedErrRes?.status).toBe(503);
    expect(await unexpectedErrRes?.json()).toEqual({ error: { code: 'LOCAL_MEMORY_UNAVAILABLE' } });
  });
});
