import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import { ProjectAccess } from '@mosetta/server-action/access';
import type { ICaller, ISiteOfCall } from '@mosetta/server-action/core';
import { AddProjectDomainAction, ListProjectDomainsAction, RemoveProjectDomainAction, VerifyProjectDomainAction } from '../tiles/domains/domainsActions';

const origin = 'https://shop.mosetta.test';
const projectId = 'shop';
const request = ProjectAccess.withContext(new Request(origin), { projectId, scopeIds: ['common'] });
const owner = { may: [{ projectId, permission: '*', scopeId: '*' }] };
const delegatedManager = { may: [{ projectId, permission: '@mosetta/editor.domains.manage', scopeId: '*' }] };
const scopedManager = { may: [{ projectId, permission: '@mosetta/editor.domains.manage', scopeId: 'common' }] };
const member = { may: [{ projectId, permission: 'secrets.manage', scopeId: '*' }] };
const otherOwner = { may: [{ projectId: 'other', permission: '*', scopeId: '*' }] };
const access = <T>(input: T, caller: ICaller | null, target = request) => ({ input, caller, request: target, block: null });
const payload = <T>(input: T) => ({ input, block: null });
const snapshot = { canManage: true, cnameTarget: 'sites.mosetta.test', domains: [] };

function siteWith(replies: readonly Response[] = []) {
  const fetch = vi.fn<ISiteOfCall['fetch']>();
  for (const reply of replies) fetch.mockResolvedValueOnce(reply);
  return { origin, code: null, fetch };
}

describe('Domains action scope and host contract', () => {
  it('@action:editor.domains.list validates input, lists for members and refuses anonymous or cross-project callers', async () => {
    const site = siteWith([Response.json({ ...snapshot, canManage: false }), new Response('unavailable', { status: 501 })]);
    const action = new ListProjectDomainsAction(site);
    expect(action.createSchema({ builder: z }).safeParse({ projectId: 'other' }).success).toBe(false);
    expect(action.authorize(access({}, null))).toBe(false);
    expect(action.authorize(access({}, otherOwner))).toBe(false);
    expect(action.authorize(access({}, owner, new Request(origin)))).toBe(false);
    expect(action.authorize(access({}, member))).toBe(true);
    await expect(action.action()).resolves.toEqual({ ...snapshot, canManage: false });
    expect(site.fetch).toHaveBeenNthCalledWith(1, '/__mosetta__/domains', { method: 'GET', headers: { accept: 'application/json' } });
    await expect(action.action()).rejects.toMatchObject({ status: 501, code: 'DOMAINS_UNAVAILABLE' });
  });

  it('@action:editor.domains.add @action:editor.domains.verify @action:editor.domains.remove authorize and validate mutations with the delegated project permission', () => {
    const site = siteWith();
    const add = new AddProjectDomainAction(site);
    const verify = new VerifyProjectDomainAction(site);
    const remove = new RemoveProjectDomainAction(site);
    expect(add.createSchema({ builder: z }).safeParse({ domain: ' ' }).success).toBe(false);
    expect(verify.createSchema({ builder: z }).safeParse({ id: '' }).success).toBe(false);
    expect(remove.createSchema({ builder: z }).safeParse({ id: 'domain', site: 'other' }).success).toBe(false);
    for (const caller of [null, member, otherOwner, scopedManager]) {
      expect(add.authorize(access({ domain: 'shop.example.com' }, caller))).toBe(false);
      expect(verify.authorize(access({ id: 'domain' }, caller))).toBe(false);
      expect(remove.authorize(access({ id: 'domain' }, caller))).toBe(false);
    }
    for (const caller of [owner, delegatedManager]) {
      expect(add.authorize(access({ domain: 'shop.example.com' }, caller))).toBe(true);
      expect(verify.authorize(access({ id: 'domain' }, caller))).toBe(true);
      expect(remove.authorize(access({ id: 'domain' }, caller))).toBe(true);
    }
    expect(site.fetch).not.toHaveBeenCalled();
  });

  it('@action:editor.domains.add @action:editor.domains.verify @action:editor.domains.remove forward the operation, return its new snapshot, and surface host errors', async () => {
    const taken = Response.json({ error: { code: 'DOMAIN_TAKEN', message: 'Domain already exists' } }, { status: 409 });
    const pending = { id: 'domain', domain: 'shop.example.com', status: 'pending', verificationToken: 'token' };
    const verified = { ...pending, status: 'verified' };
    const denied = Response.json({ error: { code: 'DOMAIN_MANAGEMENT_REQUIRED' } }, { status: 403 });
    const missing = Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
    const site = siteWith([
      Response.json({ ...snapshot, domains: [pending] }), taken,
      Response.json({ ...snapshot, domains: [pending], verified: false, reason: 'Missing TXT' }),
      Response.json({ ...snapshot, domains: [verified], verified: true }), denied, Response.json(snapshot), missing,
    ]);
    const add = new AddProjectDomainAction(site);
    const verify = new VerifyProjectDomainAction(site);
    const remove = new RemoveProjectDomainAction(site);
    const domain = payload({ domain: pending.domain });
    const id = payload({ id: pending.id });
    await expect(add.action(domain)).resolves.toMatchObject({ domains: [pending] });
    await expect(add.action(domain)).rejects.toMatchObject({ status: 409, code: 'DOMAIN_TAKEN', message: 'Domain already exists' });
    await expect(verify.action(id)).resolves.toMatchObject({ verified: false, reason: 'Missing TXT' });
    await expect(verify.action(id)).resolves.toMatchObject({ verified: true, domains: [verified] });
    await expect(verify.action(id)).rejects.toMatchObject({ status: 403, code: 'DOMAIN_MANAGEMENT_REQUIRED' });
    await expect(remove.action(id)).resolves.toEqual(snapshot);
    await expect(remove.action(id)).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(site.fetch.mock.calls.map(([path, init]) => [path, init?.method, init?.body])).toEqual([
      ['/__mosetta__/domains', 'POST', JSON.stringify(domain.input)],
      ['/__mosetta__/domains', 'POST', JSON.stringify(domain.input)],
      ['/__mosetta__/domains', 'PUT', JSON.stringify(id.input)],
      ['/__mosetta__/domains', 'PUT', JSON.stringify(id.input)],
      ['/__mosetta__/domains', 'PUT', JSON.stringify(id.input)],
      ['/__mosetta__/domains', 'DELETE', JSON.stringify(id.input)],
      ['/__mosetta__/domains', 'DELETE', JSON.stringify(id.input)],
    ]);
  });
});
