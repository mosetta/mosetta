import { afterEach, describe, expect, it, vi } from 'vitest';
import content from '../../editor/tiles/content/content.server';
import { mutationValue } from '../../content/src/managed';
import { boundedContentValidationIssues, ContentCommandError } from '../../content/src/commandError';
import { IDENTITY_HEADER } from '../../server-action/src/core/core';
import { ProjectAccess } from '../../server-action/src/access/access';
const projectId = 'content-transport';
const target = { resourceId: 'saved-resource', incarnation: 'saved-incarnation', accessVersion: 1 };
afterEach(() => vi.unstubAllGlobals());
async function call(answer: () => Promise<Response>, action = 'createPage', readable = false) {
  const network = vi.fn(() => Promise.reject(new Error('No network fallback'))); vi.stubGlobal('fetch', network);
  const outbound = { fetch: vi.fn(answer) };
  const request = ProjectAccess.withContext(new Request('https://site.test/api/server-action/content/' + action, {
    method: 'POST', headers: { 'content-type': 'application/json', [IDENTITY_HEADER]: JSON.stringify({ id: 'limited', may: [
      { projectId, permission: action === 'createPage' ? 'content.edit' : 'content.publish', scopeId: 'common' },
      ...(readable ? [{ projectId, permission: 'content.read', scopeId: 'common' }] : []),
    ] }) }, body: JSON.stringify(action === 'createPage' ? { name: 'article', scopeId: 'common', page: { id: 'root', reference: '_ns_project_t_component_n_Page_v_1_0_0', pattern: '/article', children: [] } }
      : { name: 'article', target, draftId: 'draft-1' }),
  }), { projectId, scopeIds: ['common'] });
  const reply = await content.fetch(request, { PROVIDER_ORIGIN: 'https://provider.test', CALLER_OUTBOUND: outbound });
  const body = await reply.json() as Record<string, unknown>;
  expect(outbound.fetch).toHaveBeenCalledTimes(1); expect(network).not.toHaveBeenCalled();
  return { status: reply.status, body };
}

describe('bounded publication details and unknown command transport through the actual SDK', () => {
  it.each([
    { name: 'lost reply', answer: () => Promise.reject(new Error('PRIVATE_CALLBACK_DIAGNOSTIC')) },
    { name: 'invalid success JSON', answer: () => Promise.resolve(new Response('PRIVATE_JSON_DIAGNOSTIC')) },
    { name: 'non-JSON unavailable', answer: () => Promise.resolve(new Response('PRIVATE_UPSTREAM_DIAGNOSTIC', { status: 503 })) },
  ])('returns generic503 once for $name without retry or raw diagnostics', async ({ answer }) => {
    const result = await call(answer);
    expect(result).toEqual({ status: 503, body: { error: { code: 'CONTENT_COMMAND_REFUSED', message: 'The content request could not be completed' } } });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_');
  });

  it('checks HTTP status before parsing even a non-JSON409 and preserves typed CAS conflicts', async () => {
    expect(await call(() => Promise.resolve(new Response('PRIVATE_NON_JSON', { status: 409 })))).toEqual({ status: 200, body: { ok: false, code: 'IMMUTABLE', message: 'Content command refused' } });
    expect(await call(() => Promise.resolve(Response.json({ ok: false, code: 'CONFLICT' })))).toEqual({ status: 200, body: { ok: false, code: 'CONFLICT', message: 'Content command refused' } });
  });

  it('carries only the explicitly granted bounded validation issues through CommandError and editor action', async () => {
    const result = await call(() => Promise.resolve(Response.json({ ok: false, code: 'PUBLISH_VALIDATION', issues: ['the host\'s own module must be published'] })), 'publishPage', true);
    expect(result).toEqual({ status: 200, body: { ok: false, code: 'PUBLISH_VALIDATION', message: 'Content command refused', issues: ['the host\'s own module must be published'] } });
    expect(await call(() => Promise.resolve(Response.json({ ok: false, code: 'PUBLISH_VALIDATION' })), 'publishPage')).toEqual({ status: 200, body: { ok: false, code: 'PUBLISH_VALIDATION', message: 'Content command refused' } });
  });

  it.each([
    { ok: false, code: 'PUBLISH_VALIDATION', issues: ['x'.repeat(1025)] },
    { ok: false, code: 'PUBLISH_VALIDATION', issues: Array.from({ length: 33 }, () => 'x') },
    { ok: false, code: 'PUBLISH_VALIDATION', issues: [123] },
    { ok: false, code: 'CONFLICT', issues: ['PRIVATE_UNRELATED_DIAGNOSTIC'] },
  ])('rejects malformed or misplaced diagnostic payloads without exposing them', async (failure) => {
    expect(await call(() => Promise.resolve(Response.json(failure)), 'publishPage')).toMatchObject({ status: 503 });
  });

  it('preserves authorized validation details through a direct typed port result too', () => {
    expect(() => mutationValue({ ok: false, code: 'PUBLISH_VALIDATION', issues: ['Allowed diagnostic'] })).toThrowError(ContentCommandError);
    try {
      mutationValue({ ok: false, code: 'PUBLISH_VALIDATION', issues: ['Allowed diagnostic'] });
    } catch (error) {
      expect(error).toMatchObject({ code: 'PUBLISH_VALIDATION', issues: ['Allowed diagnostic'] });
    }
  });

  it('strictly bounds issue count, per-line length and total UTF-8 bytes, only for publish validation', () => {
    const original = Array.from({ length: 100 }, () => '😀'.repeat(10_000));
    const bounded = boundedContentValidationIssues(original);
    expect(bounded.length).toBeLessThanOrEqual(32);
    expect(bounded.every((line) => line.length <= 1024)).toBe(true);
    expect(bounded.reduce((sum, line) => sum + new TextEncoder().encode(line).byteLength, 0)).toBeLessThanOrEqual(8192);
    expect(new ContentCommandError('CONFLICT', original).issues).toBeUndefined();
    expect(original[0].length).toBe(20_000);
  });
});
