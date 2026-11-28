import { describe, expect, it } from 'vitest';
import {
  CODE_GRANT,
  GRANT_MAX,
  MEDIA_GRANT,
  PREVIEWS_GRANT,
  REPOSITORIES_GRANT,
  ServiceProtocolCodec,
  assertValidServiceOrigin,
  stripServiceRequestHeaders,
} from '../src/protocolEntry';

describe('ServiceProtocolCodec', () => {
  it('parses server-action paths and rejects invalid formats', () => {
    expect(ServiceProtocolCodec.actionOfPath('/api/server-action/_ns_mosetta-ui_t_server_n_search_v_1_2_3/run')).toEqual({
      fullId: '_ns_mosetta-ui_t_server_n_search_v_1_2_3',
      brand: 'mosetta-ui',
      tile: 'search',
      action: 'run',
    });
    expect(ServiceProtocolCodec.actionOfPath('/api/server-action/_ns_bad/run')).toBeNull();
    expect(ServiceProtocolCodec.actionOfPath('/api/server-action/_ns_a_t_client_n_b_v_1/c')).toBeNull();
    expect(ServiceProtocolCodec.actionOfPath('/api/server-action/_ns_a_t_server_n_b_v_1/c/extra')).toBeNull();
  });

  it('validates, deduplicates, and checks grants', () => {
    const valid = ServiceProtocolCodec.grantOf([
      'mosetta-editor/content',
      'blog-kit',
      PREVIEWS_GRANT,
      MEDIA_GRANT,
      CODE_GRANT,
      REPOSITORIES_GRANT,
      'blog-kit',
    ]);
    expect(valid).toEqual([
      'mosetta-editor/content',
      'blog-kit',
      PREVIEWS_GRANT,
      MEDIA_GRANT,
      CODE_GRANT,
      REPOSITORIES_GRANT,
    ]);
    expect(ServiceProtocolCodec.grantAllows(valid!, 'blog-kit', 'anything')).toBe(true);
    expect(ServiceProtocolCodec.grantAllows(valid!, 'mosetta-editor', 'content')).toBe(true);
    expect(ServiceProtocolCodec.grantAllows(valid!, 'mosetta-editor', 'memory')).toBe(false);

    expect(ServiceProtocolCodec.grantOf('not-an-array')).toBeNull();
    expect(ServiceProtocolCodec.grantOf(['@secrets'])).toBeNull();
    expect(ServiceProtocolCodec.grantOf(['@media/extra'])).toBeNull();
    expect(ServiceProtocolCodec.grantOf(['UpperCase'])).toBeNull();
    expect(ServiceProtocolCodec.grantOf(Array.from({ length: GRANT_MAX + 1 }, (_, i) => `brand-${i}`))).toBeNull();
  });

  it('validates origins, brands, versions, asked equivalence, and semver ordering', () => {
    expect(ServiceProtocolCodec.isValidOrigin('https://shop.mosetta.dev')).toBe(true);
    expect(ServiceProtocolCodec.isValidOrigin('http://localhost:8080')).toBe(true);
    expect(ServiceProtocolCodec.isValidOrigin('https://shop.mosetta.dev/path')).toBe(false);
    expect(ServiceProtocolCodec.isValidOrigin('javascript:alert(1)')).toBe(false);

    expect(ServiceProtocolCodec.isValidBrand('mosetta-assistant')).toBe(true);
    expect(ServiceProtocolCodec.isValidBrand('1-starts-with-digit')).toBe(false);
    expect(ServiceProtocolCodec.isValidBrand('BadCase')).toBe(false);

    expect(ServiceProtocolCodec.isValidVersion('1.2.3')).toBe(true);
    expect(ServiceProtocolCodec.isValidVersion('1.2.3-rc.1')).toBe(true);
    expect(ServiceProtocolCodec.isValidVersion('1.2')).toBe(false);

    expect(ServiceProtocolCodec.olderThan('0.9.9', '1.0.0')).toBe(true);
    expect(ServiceProtocolCodec.olderThan('1.0.0', '1.0.1')).toBe(true);
    expect(ServiceProtocolCodec.olderThan('1.2.0', '1.2.0')).toBe(false);
    expect(ServiceProtocolCodec.olderThan('2.0.0', '1.9.9')).toBe(false);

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
});
