import { expect, it, vi } from 'vitest';
import { HostProjectMemory, PROJECT_MEMORY_PATH } from '../src/projectMemory';

it('keeps the home projection batched, forwards saved targets and never retries unknown outcomes', async () => {
  const calls: unknown[] = [];
  const target = { resourceId: 'item', incarnation: 'first', accessVersion: 4 };
  const scopeId = 'common';
  const fetch = vi.fn((path: string, init?: RequestInit) => {
    expect(path).toBe(PROJECT_MEMORY_PATH);
    expect(init?.method).toBe('POST');
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : 'null');
    calls.push(body);
    if (body.action === 'readHomeMemory') return Promise.resolve(Response.json({ notes: null, resources: [], entries: [] }));
    if (body.action === 'readNotes') return Promise.resolve(Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 }));
    if (body.action === 'listResources') return Promise.resolve(new Response('offline', { status: 502 }));
    if (body.action === 'unlinkResource') return Promise.reject(new Error('connection lost'));
    return Promise.resolve(Response.json({ ok: true, target }));
  });
  const memory = new HostProjectMemory({ origin: 'https://site.test', code: null, fetch });
  expect(await memory.readHomeMemory({ journalLimit: 10 })).toEqual({ notes: null, resources: [], entries: [] });
  expect(calls).toEqual([{ action: 'readHomeMemory', input: { journalLimit: 10 } }]);
  await expect(memory.readNotes()).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  await expect(memory.listResources()).rejects.toMatchObject({ status: 502, code: 'PROJECT_MEMORY_UNAVAILABLE' });
  await expect(memory.unlinkResource({ target })).rejects.toMatchObject({ status: 503, code: 'PROJECT_MEMORY_UNAVAILABLE' });
  expect(fetch).toHaveBeenCalledTimes(4);
  await memory.createNotes({ scopeId, text: 'first' });
  await memory.editNotes({ target, rev: 1, append: 'more' });
  await memory.move({ kind: 'notes', target, scopeId });
  await memory.delete({ kind: 'notes', target });
  expect(calls.slice(4)).toEqual([
    { action: 'createNotes', input: { scopeId, text: 'first' } },
    { action: 'editNotes', input: { target, rev: 1, append: 'more' } },
    { action: 'move', input: { kind: 'notes', target, scopeId } },
    { action: 'delete', input: { kind: 'notes', target } },
  ]);
});
