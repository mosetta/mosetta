import { describe, expect, it } from 'vitest';
import { DEVICE_GRANT, IdentityAuthorizationCodes, IdentitySecrets } from '../../identity/src/identity';
import { deviceFixture } from './deviceFixture';

for (const sql of [false, true]) describe(`Root device flow (${sql ? 'real SQLite' : 'memory'})`, () => {
  it('reuses explicit program consent, freezes its finite ceiling and consumes just once', async () => {
    const f = await deviceFixture(sql);
    try {
      const started = await f.start();
      expect(started.user_code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
      expect(started.verification_uri).toBe(f.origin + '/device');
      const callback = await f.approve(started.user_code);
      await f.devices.complete(callback.searchParams.get('state')!, callback.searchParams.get('code'));
      f.advance(5);
      const tokens = await f.devices.poll({ clientId: f.client.id, deviceCode: started.device_code, verifier: f.verifierText });
      const proof = await f.verifier.verify(tokens.accessToken);
      expect(proof.kind).toBe('program');
      expect(tokens.sessionId).not.toBe(f.root.sessionId);
      expect(tokens.expiresAt - f.now()).toBe(600);
      expect(tokens.sessionExpiresAt - f.now()).toBe(30 * 86400);
      expect(await f.sessions.grant(proof.grantId!)).toMatchObject({ ceiling: f.may });
      await expect(f.devices.poll({ clientId: f.client.id, deviceCode: started.device_code, verifier: f.verifierText })).rejects.toMatchObject({ code: 'expired_token' });
      await expect(f.devices.complete(callback.searchParams.get('state')!, callback.searchParams.get('code'))).rejects.toMatchObject({ status: 400 });
    } finally {
      f.close();
    }
  });

  it('does not burn an attempt on a wrong client/verifier and binds completion to the exact program code', async () => {
    const f = await deviceFixture(sql);
    try {
      const started = await f.start();
      const callback = await f.approve(started.user_code);
      const other = await f.clients.register({ name: 'Another', redirectUris: [f.origin + '/device/complete'], grantTypes: ['authorization_code', DEVICE_GRANT] });
      const wrong = await f.codes.issue({ mode: 'program', clientId: other.id, redirectUri: f.origin + '/device/complete', challenge: f.challenge,
        personId: f.personId, sessionId: f.root.sessionId, label: 'Wrong client', ceiling: f.may });
      await expect(f.devices.complete(callback.searchParams.get('state')!, wrong.code)).rejects.toMatchObject({ status: 401 });
      const wrongPkce = await f.codes.issue({ mode: 'program', clientId: f.client.id, redirectUri: f.origin + '/device/complete',
        challenge: await IdentityAuthorizationCodes.challenge('x'.repeat(43)), personId: f.personId, sessionId: f.root.sessionId, label: 'Wrong PKCE', ceiling: f.may });
      await expect(f.devices.complete(callback.searchParams.get('state')!, wrongPkce.code)).rejects.toMatchObject({ status: 401 });
      const wrongRedirect = await f.codes.issue({ mode: 'program', clientId: f.client.id, redirectUri: f.origin + '/device/complete?extra=1',
        challenge: f.challenge, personId: f.personId, sessionId: f.root.sessionId, label: 'Wrong redirect', ceiling: f.may });
      await expect(f.devices.complete(callback.searchParams.get('state')!, wrongRedirect.code)).rejects.toMatchObject({ status: 401 });
      const browser = await f.codes.issue({ mode: 'browser', clientId: f.client.id, redirectUri: f.origin + '/device/complete',
        challenge: f.challenge, personId: f.personId, sessionId: f.root.sessionId, label: 'Browser branch', ceiling: null });
      await expect(f.devices.complete(callback.searchParams.get('state')!, browser.code)).rejects.toMatchObject({ status: 401 });
      await f.devices.complete(callback.searchParams.get('state')!, callback.searchParams.get('code'));
      f.advance(5);
      await expect(f.devices.poll({ clientId: other.id, deviceCode: started.device_code, verifier: f.verifierText })).rejects.toMatchObject({ code: 'expired_token' });
      await expect(f.devices.poll({ clientId: f.client.id, deviceCode: started.device_code, verifier: 'x'.repeat(43) })).rejects.toMatchObject({ code: 'expired_token' });
      expect((await f.devices.poll({ clientId: f.client.id, deviceCode: started.device_code, verifier: f.verifierText })).accessToken).toBeTypeOf('string');
    } finally {
      f.close();
    }
  });

  it('enforces slow_down, expiry, denial and one atomic outcome across concurrent polls', async () => {
    const f = await deviceFixture(sql);
    try {
      const started = await f.start();
      const poll = () => f.devices.poll({ clientId: f.client.id, deviceCode: started.device_code, verifier: f.verifierText });
      await expect(poll()).rejects.toMatchObject({ code: 'slow_down' });
      f.advance(10);
      await expect(poll()).rejects.toMatchObject({ code: 'authorization_pending' });
      const callback = await f.approve(started.user_code);
      await f.devices.complete(callback.searchParams.get('state')!, null);
      f.advance(10);
      const results = await Promise.allSettled([poll(), poll()]);
      expect(results.map((one) => one.status === 'rejected' ? (one.reason as { code: string }).code : 'minted').sort()).toEqual(['access_denied', 'expired_token']);
      const expired = await f.start();
      f.advance(600);
      await expect(f.devices.poll({ clientId: f.client.id, deviceCode: expired.device_code, verifier: f.verifierText })).rejects.toMatchObject({ code: 'expired_token' });
    } finally {
      f.close();
    }
  });

  it('mints just one program from simultaneous approved polls and never retries a failed code exchange', async () => {
    const f = await deviceFixture(sql);
    try {
      const started = await f.start();
      const callback = await f.approve(started.user_code);
      await f.devices.complete(callback.searchParams.get('state')!, callback.searchParams.get('code'));
      f.advance(5);
      const poll = () => f.devices.poll({ clientId: f.client.id, deviceCode: started.device_code, verifier: f.verifierText });
      const results = await Promise.allSettled([poll(), poll()]);
      expect(results.filter((one) => one.status === 'fulfilled')).toHaveLength(1);
      const second = await f.start();
      const later = await f.approve(second.user_code);
      await f.devices.complete(later.searchParams.get('state')!, later.searchParams.get('code'));
      f.advance(60);
      const expiredCode = () => f.devices.poll({ clientId: f.client.id, deviceCode: second.device_code, verifier: f.verifierText });
      await expect(expiredCode()).rejects.toMatchObject({ code: 'INVALID_PASS' });
      await expect(expiredCode()).rejects.toMatchObject({ code: 'expired_token' });
    } finally {
      f.close();
    }
  });

  it('keeps the final parent guard after code consumption and never allocates an orphan program', async () => {
    const f = await deviceFixture(sql);
    try {
      if (f.raw) expect(f.raw.prepare('SELECT CAST(strftime(?, ?) AS INTEGER) AS now').get('%s', 'now')!.now).toBe(f.now());
      const started = await f.start();
      const callback = await f.approve(started.user_code);
      await f.devices.complete(callback.searchParams.get('state')!, callback.searchParams.get('code'));
      f.advance(5);
      if (f.raw) expect(f.raw.prepare('SELECT CAST(strftime(?, ?) AS INTEGER) AS now').get('%s', 'now')!.now).toBe(f.now());
      const create = f.sessions.createProgram.bind(f.sessions);
      f.sessions.createProgram = async (session, hash, grant, approval, now) => {
        // The code and initial parent check succeeded; revocation races the final atomic insert.
        expect(await f.sessions.revoke(f.root.sessionId, f.personId, f.now())).toBe(true);
        return create(session, hash, grant, approval, now);
      };
      const poll = () => f.devices.poll({ clientId: f.client.id, deviceCode: started.device_code, verifier: f.verifierText });
      await expect(poll()).rejects.toMatchObject({ code: 'INVALID_PASS' });
      expect((await f.sessions.list(f.personId)).map((one) => one.id)).toEqual([f.root.sessionId]);
      if (f.raw) {
        expect(f.raw.prepare('SELECT COUNT(*) AS n FROM identity_grants').get()!.n).toBe(0);
        expect(f.raw.prepare('SELECT COUNT(*) AS n FROM identity_refresh').get()!.n).toBe(1);
      }
      await expect(poll()).rejects.toMatchObject({ code: 'expired_token' });
    } finally {
      f.close();
    }
  });

  it('rate limits code entry and never exposes raw device/state secrets in stored selectors', async () => {
    const f = await deviceFixture(sql);
    try {
      const started = await f.start();
      const kept = await f.store.byUser(await IdentitySecrets.hash(started.user_code.replace('-', '')), f.now());
      expect(JSON.stringify(kept)).not.toContain(started.device_code);
      for (let attempt = 0; attempt < 10; attempt++) await expect(f.devices.verification('AAAA-AAAA', 'address')).rejects.toMatchObject({ status: 400 });
      await expect(f.devices.verification(started.user_code, 'address')).rejects.toMatchObject({ status: 403 });
      f.advance(60);
      expect(await f.devices.verification(started.user_code, 'address')).toContain('/authorize?request=');
    } finally {
      f.close();
    }
  });

  it('uses Root-only verification POST and gives public device metadata/token errors without browser promotion', async () => {
    const f = await deviceFixture(sql);
    try {
      const metadata = await f.oauth.handle(new Request(f.origin + '/.well-known/oauth-authorization-server'));
      expect(await metadata?.json()).toMatchObject({ device_authorization_endpoint: f.origin + '/device_authorization', grant_types_supported: expect.arrayContaining([DEVICE_GRANT]) });
      const started = await f.start();
      const verify = (origin: string) => new Request(f.origin + '/device', { method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ user_code: started.user_code }) });
      const form = (await f.browser.handle(new Request(f.origin + '/device?user_code=' + started.user_code)))!;
      expect(form.headers.get('referrer-policy')).toBe('same-origin');
      expect(form.headers.get('content-security-policy')).toContain('default-src \'none\'');
      expect(form.headers.get('content-security-policy')).not.toContain('form-action');
      expect(await form.text()).toContain('<form method="post" action="/device">');
      for (const origin of ['null', 'https://evil.test']) expect((await f.browser.handle(verify(origin)))?.status).toBe(403);
      const redirect = (await f.browser.handle(verify(f.origin)))!;
      expect(redirect.headers.get('location')).toContain(f.origin + '/authorize?request=');
      expect(redirect.headers.get('referrer-policy')).toBe('no-referrer');
      const invalid = (await f.browser.handle(new Request(f.origin + '/device?user_code=%22%3E%3Cscript%3E')))!;
      expect(invalid.status).toBe(400);
      expect(invalid.headers.get('referrer-policy')).toBe('no-referrer');
    } finally {
      f.close();
    }
  });
});
