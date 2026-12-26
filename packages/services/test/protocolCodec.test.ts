import { isDoorCallbackAuthorized } from '../src/serviceCallbackAuth';
import { describe, expect, it } from 'vitest';
import {
  CODE_GRANT,
  GRANT_MAX,
  MEDIA_GRANT,
  PREVIEWS_GRANT,
  REPOSITORIES_GRANT,
  SealedServiceConnections,
  ServiceProtocolCodec,
  assertValidServiceOrigin,
  stripServiceRequestHeaders,
} from '../src/protocolEntry';
import type { IHeldValues } from '../src/protocolTypes';

describe('ServiceProtocolCodec', () => {
  it('parses server-action paths and rejects invalid formats', () => {
    expect(ServiceProtocolCodec.actionOfPath('/api/server-action/@mosetta/ui@1.2.3/search/server/run')).toEqual({
      fullId: '@mosetta/ui@1.2.3/search/server',
      brand: '@mosetta/ui',
      tile: 'search',
      action: 'run',
    });
    expect(ServiceProtocolCodec.actionOfPath('/api/server-action/bad/run')).toBeNull();
    expect(ServiceProtocolCodec.actionOfPath('/api/server-action/a@1.0.0/b/component/c')).toBeNull();
    expect(ServiceProtocolCodec.actionOfPath('/api/server-action/a@1.0.0/b/server/c/extra')).toBeNull();
  });

  it('validates, deduplicates, and checks grants', () => {
    const valid = ServiceProtocolCodec.grantOf([
      '@mosetta/editor/content',
      'blog-kit',
      PREVIEWS_GRANT,
      MEDIA_GRANT,
      CODE_GRANT,
      REPOSITORIES_GRANT,
      'blog-kit',
    ]);
    expect(valid).toEqual([
      '@mosetta/editor/content',
      'blog-kit',
      PREVIEWS_GRANT,
      MEDIA_GRANT,
      CODE_GRANT,
      REPOSITORIES_GRANT,
    ]);
    expect(ServiceProtocolCodec.grantAllows(valid!, 'blog-kit', 'anything')).toBe(true);
    expect(ServiceProtocolCodec.grantAllows(valid!, '@mosetta/editor', 'content')).toBe(true);
    expect(ServiceProtocolCodec.grantAllows(valid!, '@mosetta/editor', 'memory')).toBe(false);

    expect(ServiceProtocolCodec.grantOf('not-an-array')).toBeNull();
    expect(ServiceProtocolCodec.grantOf(['@secrets'])).toBeNull();
    expect(ServiceProtocolCodec.grantOf(['@media/extra'])).toBeNull();
    expect(ServiceProtocolCodec.grantOf(['UpperCase'])).toBeNull();
    expect(ServiceProtocolCodec.grantOf(Array.from({ length: GRANT_MAX + 1 }, (_, i) => `brand-${i}`))).toBeNull();

    const unified = ServiceProtocolCodec.grantOf([
      'content.read', 'content.write', 'media.read', 'media.write', 'previews.share',
      'code.read', 'code.manage', 'repositories.read', 'database.read', 'database.write', 'actions.invoke',
    ]);
    expect(unified).toHaveLength(11);
    expect(ServiceProtocolCodec.hasCapability(unified!, 'media.read')).toBe(true);
    expect(ServiceProtocolCodec.hasCapability(['@media'], 'media.read')).toBe(true);
    expect(ServiceProtocolCodec.hasCapability(['@code'], 'code.manage')).toBe(true);
    expect(ServiceProtocolCodec.hasCapability(['@previews'], 'previews.share')).toBe(true);
    expect(ServiceProtocolCodec.hasCapability(['@repositories'], 'repositories.read')).toBe(true);
    expect(ServiceProtocolCodec.hasCapability(['media.read'], 'media.write')).toBe(false);

    expect(isDoorCallbackAuthorized({
      pathname: '/__mosetta__/capabilities/database/@shop%2Fcart/query',
      method: 'POST',
      grants: [['database.read']],
      contentAllowed: true,
    })).toBe(true);
    expect(isDoorCallbackAuthorized({
      pathname: '/__mosetta__/capabilities/media/upload',
      method: 'POST',
      grants: [['media.read']],
      contentAllowed: true,
    })).toBe(false);
    expect(isDoorCallbackAuthorized({
      pathname: '/__mosetta__/repositories',
      method: 'GET',
      grants: [['repositories.read']],
      contentAllowed: true,
    })).toBe(true);
  });

  it('validates origins, brands, versions, asked equivalence, and semver ordering', () => {
    expect(ServiceProtocolCodec.isValidOrigin('https://shop.mosetta.dev')).toBe(true);
    expect(ServiceProtocolCodec.isValidOrigin('http://localhost:8080')).toBe(true);
    expect(ServiceProtocolCodec.isValidOrigin('https://shop.mosetta.dev/path')).toBe(false);
    expect(ServiceProtocolCodec.isValidOrigin('javascript:alert(1)')).toBe(false);

    expect(ServiceProtocolCodec.isValidBrand('@mosetta/assistant')).toBe(true);
    expect(ServiceProtocolCodec.isValidBrand('.starts-with-dot')).toBe(false);
    expect(ServiceProtocolCodec.isValidBrand('BadCase')).toBe(false);

    expect(ServiceProtocolCodec.isValidVersion('1.2.3')).toBe(true);
    expect(ServiceProtocolCodec.isValidVersion('1.2.3-rc.1')).toBe(true);
    expect(ServiceProtocolCodec.isValidVersion('1.2')).toBe(false);

    expect(ServiceProtocolCodec.olderThan('0.9.9', '1.0.0')).toBe(true);
    expect(ServiceProtocolCodec.olderThan('1.0.0', '1.0.1')).toBe(true);
    expect(ServiceProtocolCodec.olderThan('1.2.0', '1.2.0')).toBe(false);
    expect(ServiceProtocolCodec.olderThan('2.0.0', '1.9.9')).toBe(false);
    expect(ServiceProtocolCodec.olderThan('1.0.0-rc.1', '1.0.0')).toBe(true);
    expect(ServiceProtocolCodec.olderThan('1.0.0', '1.0.0-rc.1')).toBe(false);
    expect(ServiceProtocolCodec.olderThan('1.0.0-alpha.1', '1.0.0-beta.1')).toBe(true);
    expect(ServiceProtocolCodec.olderThan('1.0.0+1', '1.0.0+2')).toBe(false);

    const asked = { publisher: 'https://pub.test', brand: 'assistant', version: '1.0.0', grant: ['@code'] };
    expect(ServiceProtocolCodec.sameAsked(asked, { ...asked })).toBe(true);
    expect(ServiceProtocolCodec.sameAsked(asked, { ...asked, grant: ['@media'] })).toBe(false);
    expect(ServiceProtocolCodec.sameAsked(asked, { ...asked, version: '2.0.0' })).toBe(false);
  });

  it('normalizes person metadata, sealed connections, and publisher offers', () => {
    expect(ServiceProtocolCodec.personOf({ id: 'u1', via: 'github', login: 'alice', email: 'a@b.c' })).toEqual({
      id: 'u1',
      via: 'github',
      login: 'alice',
      email: 'a@b.c',
    });
    expect(ServiceProtocolCodec.personOf({ id: '', via: 'github', login: 'alice' })).toBeNull();
    expect(ServiceProtocolCodec.personOf(null)).toBeNull();

    const rawConnection = JSON.stringify({
      brand: 'assistant',
      publisher: 'https://pub.test',
      installation: 'ins_123',
      key: 'msi_123.secret',
      version: '1.0.0',
      grant: ['@code'],
      at: '2026-01-01T00:00:00Z',
      by: 'alice',
      workbench: { assistant: 'assistant.turn', bogus: 'x.y' },
    });
    expect(ServiceProtocolCodec.connectionOf(rawConnection)).toMatchObject({
      brand: 'assistant',
      workbench: { assistant: 'assistant.turn' },
    });
    expect(ServiceProtocolCodec.connectionOf('{broken')).toBeNull();
    expect(ServiceProtocolCodec.connectionOf(JSON.stringify({ brand: 'x', grant: ['@invalid'] }))).toBeNull();
    expect(ServiceProtocolCodec.connectionOf(null)).toBeNull();

    const offers = ServiceProtocolCodec.offersIn({
      services: [
        { brand: 'assistant', version: '1.0.0', title: 'Assistant', description: 'Helps', grant: ['@code'], workbench: { assistant: 'assistant.turn' } },
        { brand: 'InvalidBrand', version: '1.0.0', grant: [] },
        null,
      ],
    });
    expect(offers).toEqual([
      {
        brand: 'assistant',
        version: '1.0.0',
        title: 'Assistant',
        description: 'Helps',
        grant: ['@code'],
        workbench: { assistant: 'assistant.turn' },
      },
    ]);
  });

  it('handles key extraction, hashing, secret names, installation redaction, and listing filtering', async () => {
    const id = 'ins_' + 'a'.repeat(32);
    const key = `msi_${id}.${ServiceProtocolCodec.randomSecret()}`;
    expect(ServiceProtocolCodec.installationIdOfKey(key)).toBe(id);
    expect(ServiceProtocolCodec.installationIdOfKey('msi_short.abc')).toBeNull();

    const req = new Request('https://pub.test/', { headers: { authorization: `Bearer ${key}` } });
    expect(ServiceProtocolCodec.keyOfRequest(req)).toBe(key);
    expect(ServiceProtocolCodec.keyOfRequest(new Request('https://pub.test/'))).toBeNull();

    const hash = await ServiceProtocolCodec.hashKey(key);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(ServiceProtocolCodec.brandSecretName('mosetta-assistant')).toBe('SERVICE_MOSETTA_ASSISTANT');
    expect(ServiceProtocolCodec.declinedSecretName('mosetta-assistant')).toBe('NO_SERVICE_MOSETTA_ASSISTANT');
    expect(ServiceProtocolCodec.proofAudience('Shop.Test')).toBe('service-proof:shop.test');

    const shown = ServiceProtocolCodec.shownInstallation({
      id,
      keyHash: hash,
      consumer: 'https://shop.test',
      brand: 'assistant',
      version: '1.0.0',
      grant: ['@code'],
      person: null,
      status: 'active',
      createdAt: '2026-01-01T00:00:00Z',
    });
    expect(shown).not.toHaveProperty('keyHash');

    const refusal = ServiceProtocolCodec.refusalResponse(403, 'OWNER_ONLY', 'nope');
    expect(refusal.status).toBe(403);
    expect(refusal.headers.get('cache-control')).toBe('no-store');
    expect(await refusal.json()).toEqual({ error: { code: 'OWNER_ONLY', message: 'nope' } });

    const errorResp = new Response('fail', { status: 500 });
    expect(await ServiceProtocolCodec.grantedListing(errorResp, ['a'])).toBe(errorResp);
  });

  it('strips reserved headers and validates service origins strictly', () => {
    const dirty = new Request('https://pub.test/action', {
      method: 'POST',
      headers: {
        authorization: 'Bearer secret',
        cookie: 'session=1',
        'x-mosetta-identity': '{"forged":true}',
        'x-mosetta-service-person': '{"id":"owner"}',
        'x-mosetta-service-site': 'evil',
        'x-mosetta-service-code': 'evil',
        'x-mosetta-service-block': 'evil',
        'x-custom-ok': 'kept',
      },
    });
    const cleaned = stripServiceRequestHeaders(dirty);
    expect(cleaned.headers.get('authorization')).toBeNull();
    expect(cleaned.headers.get('cookie')).toBeNull();
    expect(cleaned.headers.get('x-mosetta-identity')).toBeNull();
    expect(cleaned.headers.get('x-mosetta-service-person')).toBeNull();
    expect(cleaned.headers.get('x-custom-ok')).toBe('kept');

    expect(assertValidServiceOrigin('https://ok.test')).toBe('https://ok.test');
    expect(() => assertValidServiceOrigin('https://user:pass@ok.test')).toThrowError();
    expect(() => assertValidServiceOrigin('ftp://ok.test')).toThrowError();
    expect(() => assertValidServiceOrigin('not a url')).toThrowError();
  });

  it('derives collision-free secret names <= 64 chars across valid npm package names and SealedServiceConnections', async () => {
    expect(ServiceProtocolCodec.brandSecretName('assistant')).toBe('SERVICE_ASSISTANT');
    expect(ServiceProtocolCodec.declinedSecretName('assistant')).toBe('NO_SERVICE_ASSISTANT');
    expect(ServiceProtocolCodec.brandSecretName('mosetta-assistant')).toBe('SERVICE_MOSETTA_ASSISTANT');
    expect(ServiceProtocolCodec.declinedSecretName('mosetta-assistant')).toBe('NO_SERVICE_MOSETTA_ASSISTANT');

    const pairs: [string, string][] = [
      ['@acme/billing', 'at_acme__billing'],
      ['my.pkg', 'my_dot_pkg'],
      ['my_pkg', 'my-pkg'],
      ['@acme/a_b', '@acme/a-b'],
      [`@acme/${'x'.repeat(208)}`, `@acme/${'x'.repeat(207)}y`],
    ];
    for (const [a, b] of pairs) {
      const ka = ServiceProtocolCodec.brandSecretName(a);
      const kb = ServiceProtocolCodec.brandSecretName(b);
      const da = ServiceProtocolCodec.declinedSecretName(a);
      const db = ServiceProtocolCodec.declinedSecretName(b);
      expect(ka).toMatch(/^SERVICE_[A-Z0-9_]{1,54}$/);
      expect(kb).toMatch(/^SERVICE_[A-Z0-9_]{1,54}$/);
      expect(da).toBe(`NO_${ka}`);
      expect(db).toBe(`NO_${kb}`);
      expect(da.length).toBeLessThanOrEqual(64);
      expect(db.length).toBeLessThanOrEqual(64);
      expect(ka).not.toBe(kb);
      expect(da).not.toBe(db);
    }

    const stored = new Map<string, string>();
    const values: IHeldValues = {
      heldNames: () => Promise.resolve([...stored.keys()]),
      held: (_p, name) => Promise.resolve(stored.get(name) ?? null),
      hold: (_p, name, value) => {
        stored.set(name, value);
        return Promise.resolve();
      },
      release: (_p, name) => Promise.resolve(stored.delete(name)),
    };
    const conns = new SealedServiceConnections({ values, projectId: 'proj-collision', cacheMs: 0 });
    await conns.put({ brand: 'my.pkg', publisher: 'https://a.test', installation: 'ins_1', key: 'k1', version: '1.0.0', grant: ['@code'], at: '2026-01-01T00:00:00Z', by: 'alice' });
    await conns.put({ brand: 'my_dot_pkg', publisher: 'https://b.test', installation: 'ins_2', key: 'k2', version: '1.0.0', grant: ['@code'], at: '2026-01-01T00:00:00Z', by: 'bob' });
    expect((await conns.get('my.pkg'))?.installation).toBe('ins_1');
    expect((await conns.get('my_dot_pkg'))?.installation).toBe('ins_2');
  });
});
