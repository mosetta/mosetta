import { describe, expect, it, vi } from 'vitest';
import { MemoryRegistry } from '@mosetta/tenancy';
import {
  DnsOwnershipVerifier,
  DOMAINS_PATH,
  handleProjectDomains,
  SITE_WORD_RE,
} from '../src/platform';
import type { IProjectDomainsHere } from '../src/platform';
import { boundedHostConfig } from '../src/host/hostHeaders';
import { platformRoutes } from '../src/platform/project';
import type { IProjectConfig } from '../src/platform/project';

describe('projectDomainsHttp & DnsOwnershipVerifier', () => {
  it('routes /domains through SITE_WORD_RE', () => {
    expect(SITE_WORD_RE.test('/__mosetta__/sites/myshop/domains')).toBe(true);
  });

  it('uses the delegated project operation for reading management status and mutating domains', async () => {
    const domain = { id: 'domain', domain: 'shop.client.io', status: 'pending', verificationToken: 'token' };
    const domains = {
      list: () => Promise.resolve([domain]),
      add: vi.fn().mockResolvedValue({ ok: true, record: domain }),
      cnameTarget: 'sites.mosetta.example',
    };
    async function route(method: 'GET' | 'POST', grant: { projectId: string; permission: string; scopeId: string }) {
      const current = { scopeIds: ['common'], may: [grant] };
      const caller = { person: { id: 'alice', login: 'Alice', via: 'test' }, proof: { via: ['tile:content'] }, current };
      const config = await boundedHostConfig({
        projectId: 'site-a',
        domains,
        identity: { caller: () => Promise.resolve(caller) },
      } as unknown as IProjectConfig);
      return platformRoutes.serve(new Request('https://site.test' + DOMAINS_PATH, {
        method,
        ...(method === 'POST' ? { body: JSON.stringify({ domain: domain.domain }) } : {}),
      }), config);
    }
    const permission = '@mosetta/editor.domains.manage';
    const manager = { projectId: 'site-a', permission, scopeId: '*' };
    for (const grant of [
      { ...manager, permission: 'secrets.manage' },
      { ...manager, scopeId: 'common' },
      { ...manager, projectId: 'site-b' },
    ]) {
      expect((await route('POST', grant))?.status).toBe(403);
      expect(await (await route('GET', grant))?.json()).toMatchObject({ canManage: false });
    }
    expect(domains.add).not.toHaveBeenCalled();
    expect(await (await route('GET', manager))?.json()).toMatchObject({ canManage: true, owner: false });
    expect((await route('POST', manager))?.status).toBe(201);
    expect(domains.add).toHaveBeenCalledWith(domain.domain);
  });

  it('handles add, DNS TXT verification, invalidation, and delete with the management guard', async () => {
    const registry = new MemoryRegistry();
    const user = await registry.signIn({ issuer: 'https://idp.example', subject: 'u1', login: 'alice' });
    const created = await registry.create({ subdomain: 'myshop', owner: { id: user.id }, newcomerLimit: 5 });
    if (!created.ok) throw new Error('expected project');
    const projectId = created.project.id;

    let txtRecordValue = '';
    const invalidated: string[] = [];
    const fakeFetch: typeof fetch = (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.searchParams.get('name') === '_mosetta.shop.client.io' && url.searchParams.get('type') === 'TXT') {
        const Answer = txtRecordValue ? [{ type: 16, data: `"${txtRecordValue}"` }] : [];
        return Promise.resolve(Response.json({ Status: 0, Answer }));
      }
      return Promise.resolve(Response.json({ Status: 3, Answer: [] }));
    };

    const here: IProjectDomainsHere = {
      list: () => registry.domains.list(projectId),
      byId: (id) => registry.domains.byId(projectId, id),
      add: (raw) => registry.domains.add(projectId, raw),
      markVerified: (id) => registry.domains.markVerified(projectId, id),
      remove: (id) => registry.domains.remove(projectId, id),
      cnameTarget: 'sites.mosetta.example',
      disallowedSuffixes: ['mosetta.example'],
      invalidate: (d) => invalidated.push(d),
      fetchImpl: fakeFetch,
    };

    const getRes = await handleProjectDomains(new Request(`https://myshop.mosetta.example${DOMAINS_PATH}`), here, { owner: false, canManage: false });
    expect(getRes.status).toBe(200);
    const forbidden = await handleProjectDomains(new Request(`https://myshop.mosetta.example${DOMAINS_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ domain: 'shop.client.io' }),
    }), here, { owner: false, canManage: false });
    expect(forbidden.status).toBe(403);

    // Rejects platform-owned subdomains.
    const reserved = await handleProjectDomains(new Request(`https://myshop.mosetta.example${DOMAINS_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ domain: 'evil.mosetta.example' }),
    }), here, { owner: true, canManage: true });
    expect(reserved.status).toBe(400);

    const postRes = await handleProjectDomains(new Request(`https://myshop.mosetta.example${DOMAINS_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ domain: 'Shop.Client.IO' }),
    }), here, { owner: true, canManage: true });
    expect(postRes.status).toBe(201);
    const postBody = await postRes.json() as { record: { id: string; domain: string; status: string; verificationToken: string } };
    expect(postBody.record.domain).toBe('shop.client.io');
    expect(postBody.record.status).toBe('pending');

    // Verify before TXT is published -> verified: false.
    const verifyMissing = await handleProjectDomains(new Request(`https://myshop.mosetta.example${DOMAINS_PATH}`, {
      method: 'PUT',
      body: JSON.stringify({ id: postBody.record.id }),
    }), here, { owner: true, canManage: true });
    expect(verifyMissing.status).toBe(200);
    expect(await verifyMissing.json()).toMatchObject({ verified: false });

    // Publish TXT token -> verified: true + invalidates cache.
    txtRecordValue = postBody.record.verificationToken;
    const verifyOk = await handleProjectDomains(new Request(`https://myshop.mosetta.example${DOMAINS_PATH}`, {
      method: 'PUT',
      body: JSON.stringify({ id: postBody.record.id }),
    }), here, { owner: true, canManage: true });
    expect(verifyOk.status).toBe(200);
    expect(await verifyOk.json()).toMatchObject({ verified: true, record: { status: 'verified' } });
    expect(invalidated).toEqual(['shop.client.io']);
    expect((await registry.byCustomDomain('shop.client.io'))?.id).toBe(projectId);

    // Delete removes domain + invalidates cache.
    const delRes = await handleProjectDomains(new Request(`https://myshop.mosetta.example${DOMAINS_PATH}?id=${postBody.record.id}`, {
      method: 'DELETE',
    }), here, { owner: true, canManage: true });
    expect(delRes.status).toBe(200);
    expect(invalidated).toEqual(['shop.client.io', 'shop.client.io']);
    expect(await registry.byCustomDomain('shop.client.io')).toBeNull();

    // Direct DnsOwnershipVerifier network error returns verified: false cleanly.
    const errRes = await DnsOwnershipVerifier.verify({
      domain: 'shop.client.io',
      verificationToken: 'tok',
      fetchImpl: () => Promise.reject(new Error('offline')),
    });
    expect(errRes.verified).toBe(false);
  });
});
