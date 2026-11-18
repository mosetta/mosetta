import { afterEach, describe, expect, it, vi } from 'vitest';
import content from '../../editor/tiles/content/content.server';
import { IDENTITY_HEADER } from '../../server-action/src/core/core';
import type { ICaller } from '../../server-action/src/core/core';
import { ProjectAccess } from '../../server-action/src/access/access';

const projectId = 'content-status';
const writer: ICaller = { id: 'writer', may: [{ projectId, permission: 'content.edit', scopeId: 'blog' }] };
const target = { resourceId: 'opaque-page', incarnation: 'first', accessVersion: 1 };
const input = { scopeId: 'blog', name: 'probe', page: { id: 'probe', reference: '_ns_shop_t_component_n_page_v_1_0_0', pattern: '/probe', children: [] } };
const request = (caller: ICaller = writer, action = 'createPage', given: object = input) => ProjectAccess.withContext(new Request('https://site.test/api/server-action/content/' + action, {
  method: 'POST', headers: { 'content-type': 'application/json', [IDENTITY_HEADER]: JSON.stringify(caller) }, body: JSON.stringify(given),
}), { projectId, scopeIds: ['common', 'blog'] });

afterEach(() => vi.unstubAllGlobals());

describe('content Root transport through actual editor action and private callback', () => {
  it.each([
    { id: 'roleless', may: [] },
    { id: 'foreign', may: [{ projectId: 'foreign-project', permission: '*', scopeId: '*' }] },
  ])('rejects the $id floor before calling Root or starting a mutation', async (caller) => {
    const outbound = { fetch: vi.fn(() => Promise.reject(new Error('A refused caller cannot reach Root'))) };
    const reply = await content.fetch(request(caller), { PROVIDER_ORIGIN: 'https://provider.test', CALLER_OUTBOUND: outbound });
    expect(reply.status, await reply.clone().text()).toBe(403);
    expect(await reply.json()).toMatchObject({ error: { code: 'SERVER_ACTION_FORBIDDEN' } });
    expect(outbound.fetch).not.toHaveBeenCalled();
  });

  it.each([
    { action: 'publishPage', permission: 'content.publish', command: 'publish' },
    { action: 'deletePage', permission: 'content.delete', command: 'delete' },
  ])('keeps $permission independent of read and delegates saved-target authorization to Root', async ({ action, permission, command }) => {
    const caller: ICaller = { id: 'limited', may: [{ projectId, permission, scopeId: 'blog' }] };
    const outbound = { fetch: vi.fn(async (given: Request) => {
      expect(new URL(given.url).pathname).toBe('/__mosetta__/content/commands');
      expect(await given.json()).toMatchObject({ action: command, input: { target } });
      return Response.json(command === 'publish' ? { ok: true, live: 1 } : { ok: true });
    }) };
    const reply = await content.fetch(request(caller, action, { target, name: 'probe', draftId: 'draft-1' }), { PROVIDER_ORIGIN: 'https://provider.test', CALLER_OUTBOUND: outbound });
    expect(reply.status, await reply.clone().text()).toBe(200);
    expect(await reply.json()).toEqual(command === 'publish' ? { ok: true, live: 1 } : { ok: true });
    expect(outbound.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 503])('preserves HTTP %i instead of reporting a successful action envelope', async (status) => {
    const outbound = { fetch: vi.fn(() => Promise.resolve(Response.json({ error: { code: 'PRIVATE_ROOT_DIAGNOSTIC', message: 'private details' } }, { status }))) };
    const reply = await content.fetch(request(), { PROVIDER_ORIGIN: 'https://provider.test', CALLER_OUTBOUND: outbound });
    expect(reply.status, await reply.clone().text()).toBe(status);
    expect(await reply.json()).toEqual({ error: { code: 'CONTENT_COMMAND_REFUSED', message: 'The content request could not be completed' } });
    expect(outbound.fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps an immutable transport conflict in its existing business envelope', async () => {
    const outbound = { fetch: vi.fn(() => Promise.resolve(Response.json({ error: { code: 'IMMUTABLE' } }, { status: 409 }))) };
    const reply = await content.fetch(request(), { PROVIDER_ORIGIN: 'https://provider.test', CALLER_OUTBOUND: outbound });
    expect(reply.status, await reply.clone().text()).toBe(200);
    expect(await reply.json()).toEqual({ ok: false, code: 'IMMUTABLE', message: 'Content command refused' });
    expect(outbound.fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps a typed Root CAS conflict in its existing domain envelope', async () => {
    const outbound = { fetch: vi.fn(() => Promise.resolve(Response.json({ ok: false, code: 'CONFLICT' }))) };
    const reply = await content.fetch(request(), { PROVIDER_ORIGIN: 'https://provider.test', CALLER_OUTBOUND: outbound });
    expect(reply.status, await reply.clone().text()).toBe(200);
    expect(await reply.json()).toEqual({ ok: false, code: 'CONFLICT', message: 'Content command refused' });
    expect(outbound.fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps another definite transport refusal as its existing domain result', async () => {
    const outbound = { fetch: vi.fn(() => Promise.resolve(Response.json({ error: { code: 'INVALID_REQUEST' } }, { status: 400 }))) };
    const reply = await content.fetch(request(), { PROVIDER_ORIGIN: 'https://provider.test', CALLER_OUTBOUND: outbound });
    expect(reply.status, await reply.clone().text()).toBe(200);
    expect(await reply.json()).toEqual({ ok: false, code: 'TRANSPORT', message: 'Content command refused' });
    expect(outbound.fetch).toHaveBeenCalledTimes(1);
  });

  it('does not add a read prerequisite, hidden read, network fallback or retry for a write-only caller', async () => {
    const network = vi.fn(() => Promise.reject(new Error('Use the private Root callback')));
    vi.stubGlobal('fetch', network);
    const outbound = { fetch: vi.fn(async (given: Request) => {
      expect(new URL(given.url).pathname).toBe('/__mosetta__/content/commands');
      expect(given.headers.has('authorization')).toBe(false);
      expect(given.headers.has('cookie')).toBe(false);
      expect(await given.json()).toMatchObject({ action: 'create', input: { scopeId: 'blog', name: 'probe' } });
      return Response.json({ ok: true, target, draftId: 'draft-1' });
    }) };
    const reply = await content.fetch(request(), { PROVIDER_ORIGIN: 'https://provider.test', CALLER_OUTBOUND: outbound });
    expect(reply.status, await reply.clone().text()).toBe(200);
    expect(await reply.json()).toEqual({ ok: true, target, draftId: 'draft-1' });
    expect(outbound.fetch).toHaveBeenCalledTimes(1);
    expect(network).not.toHaveBeenCalled();
  });
});
