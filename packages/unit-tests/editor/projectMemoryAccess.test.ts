import { describe, expect, it, vi } from 'vitest';
import memory from '../../editor/tiles/memory/memory.server';
import { IDENTITY_HEADER } from '../../server-action/src/core/core';
import type { ICaller } from '../../server-action/src/core/core';
import { ProjectAccess } from '../../server-action/src/access/access';

const PROJECT = 'project-memory-access';
const target = { resourceId: 'notes', incarnation: 'original', accessVersion: 1 };
const writer: ICaller = { id: 'u_writer', may: [{ projectId: PROJECT, permission: 'content.edit', scopeId: 'blog' }] };
const reader: ICaller = { id: 'u_reader', may: [{ projectId: PROJECT, permission: 'content.read', scopeId: 'blog' }] };

function request(action: string, caller: ICaller, input: object = {}): Request {
  return ProjectAccess.withContext(new Request(`https://site.test/api/server-action/memory/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json', [IDENTITY_HEADER]: JSON.stringify(caller) }, body: JSON.stringify(input),
  }), { projectId: PROJECT, scopeIds: ['common', 'blog'] });
}

describe('project memory through the actual editor action and private callback', () => {
  it('rejects roleless project reads before allocating a private callback operation', async () => {
    const outbound = { fetch: vi.fn(() => Promise.reject(new Error('A refused read must not run'))) };
    for (const action of ['readNotes', 'listResources', 'readJournal']) {
      const reply = await memory.fetch(request(action, { id: 'u_roleless', may: [] }), { CALLER_OUTBOUND: outbound });
      expect(reply.status).toBe(403);
      expect(await reply.json()).toMatchObject({ error: { code: 'SERVER_ACTION_FORBIDDEN' } });
    }
    expect(outbound.fetch).not.toHaveBeenCalled();
  });

  it('does not add a read prerequisite or hidden read to a write-only replacement', async () => {
    const outbound = { fetch: vi.fn(async (given: Request) => {
      expect(new URL(given.url).pathname).toBe('/__mosetta__/project-memory');
      expect(await given.json()).toEqual({ action: 'editNotes', input: { target, text: 'Replacement' } });
      return Response.json({ ok: true, target, rev: 2 });
    }) };
    const reply = await memory.fetch(request('toolEditNotes', writer, { target, text: 'Replacement' }), { CALLER_OUTBOUND: outbound });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ ok: true, target, rev: 2 });
    expect(outbound.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([{ status: 403, code: 'FORBIDDEN' }, { status: 503, code: 'IDENTITY_UNAVAILABLE' }])('preserves a Root refusal $status instead of returning a missing document or generic 500', async ({ status, code }) => {
    const outbound = { fetch: vi.fn(() => Promise.resolve(Response.json({ error: { code } }, { status }))) };
    const reply = await memory.fetch(request('readNotes', reader), { CALLER_OUTBOUND: outbound });
    expect(reply.status).toBe(status);
    expect(await reply.json()).toMatchObject({ error: { code } });
    expect(outbound.fetch).toHaveBeenCalledTimes(1);
  });

  it('reports an unknown transport outcome as unavailable without retrying', async () => {
    const outbound = { fetch: vi.fn(() => Promise.reject(new Error('Unknown transport outcome'))) };
    const reply = await memory.fetch(request('readNotes', reader), { CALLER_OUTBOUND: outbound });
    expect(reply.status).toBe(503);
    expect(await reply.json()).toMatchObject({ error: { code: 'PROJECT_MEMORY_UNAVAILABLE' } });
    expect(outbound.fetch).toHaveBeenCalledTimes(1);
  });
});
