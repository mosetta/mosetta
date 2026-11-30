import { describe, expect, it } from 'vitest';
import { MemoryRegistry } from '@mosetta/tenancy';
import {
  DnsOwnershipVerifier,
  DOMAINS_PATH,
  handleProjectDomains,
  SITE_WORD_RE,
} from '../src/platform';
import type { IProjectDomainsHere } from '../src/platform';

describe('projectDomainsHttp & DnsOwnershipVerifier', () => {
  it('routes /domains through SITE_WORD_RE', () => {
    expect(SITE_WORD_RE.test('/__mosetta__/sites/myshop/domains')).toBe(true);
  });

  it('handles add, DNS TXT verification, invalidation, and delete with owner guard', async () => {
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

    // Non-owner can GET, cannot POST.
    const getRes = await handleProjectDomains(new Request(`https://myshop.mosetta.example${DOMAINS_PATH}`), here, false);
    expect(getRes.status).toBe(200);
    const forbidden = await handleProjectDomains(new Request(`https://myshop.mosetta.example${DOMAINS_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ domain: 'shop.client.io' }),
    }), here, false);
    expect(forbidden.status).toBe(403);

    // Rejects platform-owned subdomains.
    const reserved = await handleProjectDomains(new Request(`https://myshop.mosetta.example${DOMAINS_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ domain: 'evil.mosetta.example' }),
    }), here, true);
    expect(reserved.status).toBe(400);

    // Owner adds custom domain -> pending.
    const postRes = await handleProjectDomains(new Request(`https://myshop.mosetta.example${DOMAINS_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ domain: 'Shop.Client.IO' }),
    }), here, true);
    expect(postRes.status).toBe(201);
    const postBody = await postRes.json() as { record: { id: string; domain: string; status: string; verificationToken: string } };
    expect(postBody.record.domain).toBe('shop.client.io');
    expect(postBody.record.status).toBe('pending');

    // Verify before TXT is published -> verified: false.
    const verifyMissing = await handleProjectDomains(new Request(`https://myshop.mosetta.example${DOMAINS_PATH}`, {
      method: 'PUT',
      body: JSON.stringify({ id: postBody.record.id }),
    }), here, true);
    expect(verifyMissing.status).toBe(200);
    expect(await verifyMissing.json()).toMatchObject({ verified: false });

    // Publish TXT token -> verified: true + invalidates cache.
    txtRecordValue = postBody.record.verificationToken;
    const verifyOk = await handleProjectDomains(new Request(`https://myshop.mosetta.example${DOMAINS_PATH}`, {
      method: 'PUT',
      body: JSON.stringify({ id: postBody.record.id }),
    }), here, true);
    expect(verifyOk.status).toBe(200);
    expect(await verifyOk.json()).toMatchObject({ verified: true, record: { status: 'verified' } });
    expect(invalidated).toEqual(['shop.client.io']);
    expect((await registry.byCustomDomain('shop.client.io'))?.id).toBe(projectId);

    // Delete removes domain + invalidates cache.
    const delRes = await handleProjectDomains(new Request(`https://myshop.mosetta.example${DOMAINS_PATH}?id=${postBody.record.id}`, {
      method: 'DELETE',
    }), here, true);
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
