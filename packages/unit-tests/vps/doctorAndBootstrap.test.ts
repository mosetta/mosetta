import { afterEach, describe, expect, it } from 'vitest';
import { d1Like, migrated } from '../tenancy/sqlite';
import { VpsBootstrapOwner } from '../../vps/src/vpsBootstrapOwner';
import { doctorLinesOf, parseDoctorArgs } from '../../cli/src/doctor.mjs';
import { runEnvDoctor } from '../../cli/src/doctorEnv.mjs';

const dbs: ReturnType<typeof migrated>[] = [];

afterEach(() => {
  for (const raw of dbs.splice(0)) raw.close();
});

describe('PM-0036 mosetta doctor --env and VPS one-time bootstrap owner token', () => {
  it('mosetta doctor --env performs read-only checks for surfaces, assets, OIDC, CORS, migrations, and telemetry', async () => {
    const parsed = parseDoctorArgs(['doctor', '--env', 'https://mosetta.dev', '--json']);
    expect(parsed.envUrl).toBe('https://mosetta.dev');
    expect(parsed.json).toBe(true);

    const methods: string[] = [];
    const fetchImpl: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      methods.push(`${method} ${url}`);
      if (url === 'https://mosetta.dev/' || url === 'https://platform.mosetta.dev/') {
        return Promise.resolve(new Response(
          '<!doctype html><html><head><link rel="stylesheet" href="https://code.mosetta.dev/projects/landing/app.css"></head><body><script src="https://code.mosetta.dev/projects/landing/loader.js"></script></body></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        ));
      }
      if (url.endsWith('/app.css')) return Promise.resolve(new Response('body { color: var(--nc-ink); }', { status: 200 }));
      if (url.endsWith('/loader.js')) return Promise.resolve(new Response('export const boot = 1;', { status: 200 }));
      if (url === 'https://api.mosetta.dev/.well-known/oauth-protected-resource') {
        return Promise.resolve(Response.json({ resource: 'https://api.mosetta.dev' }));
      }
      if (url === 'https://auth.mosetta.dev/.well-known/oauth-authorization-server') {
        return Promise.resolve(Response.json({ issuer: 'https://auth.mosetta.dev' }));
      }
      if (url === 'https://auth.mosetta.dev/.well-known/jwks.json') {
        return Promise.resolve(Response.json({ keys: [{ kid: 'k1', kty: 'EC' }] }));
      }
      if (url === 'https://auth.mosetta.dev/start') {
        return Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://idp.mosetta.dev/authorize?client_id=1' } }));
      }
      if (url === 'https://idp.mosetta.dev/.well-known/openid-configuration') {
        return Promise.resolve(Response.json({ issuer: 'https://idp.mosetta.dev', authorization_endpoint: 'https://idp.mosetta.dev/authorize', jwks_uri: 'https://idp.mosetta.dev/jwks' }));
      }
      if (method === 'OPTIONS' && (url.startsWith('https://code.mosetta.dev') || url.startsWith('https://cdn.mosetta.dev'))) {
        return Promise.resolve(new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*' } }));
      }
      if (url === 'https://api.mosetta.dev/v1/operator/migrate') {
        return Promise.resolve(Response.json({ ok: true, recordedMigrations: ['0001_init.sql'] }));
      }
      if (url === 'https://docs.mosetta.dev/__mosetta__/project') {
        return Promise.resolve(Response.json({ capabilities: { telemetry: '/__mosetta__/telemetry' } }));
      }
      if (url === 'https://docs.mosetta.dev/__mosetta__/telemetry/query?limit=1') {
        return Promise.resolve(Response.json({ error: { code: 'UNAUTHORIZED' } }, { status: 401 }));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    };

    const report = await runEnvDoctor('https://mosetta.dev', {
      token: 'secret-op-token-never-printed',
      skipStoredToken: true,
      fetchImpl,
    });
    expect(report.ok).toBe(true);
    expect(report.readiness).toBe('ready');
    // Strictly read-only (only GET and OPTIONS)
    expect(methods.every((m) => m.startsWith('GET ') || m.startsWith('OPTIONS '))).toBe(true);
    const rendered = doctorLinesOf(report).join('\n');
    expect(rendered).toContain('Verdict: READY');
    expect(rendered).not.toContain('secret-op-token-never-printed');
  });

  it('VpsBootstrapOwner issues a one-time token on clean VPS, creates first owner, and permanently closes bootstrap', async () => {
    const raw = migrated();
    dbs.push(raw);
    const db = d1Like(raw);
    // Seed cabinet system project + owner role
    await db.prepare(
      'INSERT INTO projects (id, subdomain, status, ready, mode, storage_prefix, created_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    ).bind('proj_cab', 'cabinet', 'active', 'shared', 'projects/cabinet', '2026-12-10T00:00:00Z').run();
    await db.prepare(
      'INSERT INTO project_roles (project_id, id, title, allowances, includes) VALUES (?, ?, ?, ?, ?)',
    ).bind('proj_cab', 'owner', 'Owner', '["*"]', '[]').run();

    // 1. Clean VPS (0 users) -> issues one-time token
    const issued = await VpsBootstrapOwner.ensureToken(db);
    expect(issued).not.toBeNull();
    expect(issued!.token.length).toBe(64);
    // Repeated ensureToken returns null (does not rotate or leak a second token)
    expect(await VpsBootstrapOwner.ensureToken(db)).toBeNull();

    // 2. Wrong token -> 403
    const badRes = await VpsBootstrapOwner.handle(
      new Request('https://auth.clean.test/bootstrap/owner', {
        method: 'POST',
        headers: { authorization: 'Bearer wrong-token', 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'owner@clean.test' }),
      }),
      { db, defaultIssuer: 'https://idp.clean.test' },
    );
    expect(badRes?.status).toBe(403);

    // 3. Valid token -> 200 creates first owner & grants owner role on cabinet
    const okRes = await VpsBootstrapOwner.handle(
      new Request('https://auth.clean.test/bootstrap/owner', {
        method: 'POST',
        headers: { authorization: `Bearer ${issued!.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'Owner@Clean.Test', subject: 'sub-owner-1' }),
      }),
      { db, defaultIssuer: 'https://idp.clean.test' },
    );
    expect(okRes?.status).toBe(200);
    const body = (await okRes!.json()) as { ok: boolean; userId: string; email: string; bootstrapClosed: boolean; projectsGranted: number };
    expect(body.ok).toBe(true);
    expect(body.email).toBe('owner@clean.test');
    expect(body.bootstrapClosed).toBe(true);
    expect(body.projectsGranted).toBe(1);

    const grant = await db.prepare('SELECT role_id FROM grants WHERE project_id = ? AND user_id = ?').bind('proj_cab', body.userId).first<{ role_id: string }>();
    expect(grant?.role_id).toBe('owner');

    // 4. Subsequent attempt with SAME token -> permanently closed (410 BOOTSTRAP_CLOSED)
    const replayRes = await VpsBootstrapOwner.handle(
      new Request('https://auth.clean.test/bootstrap/owner', {
        method: 'POST',
        headers: { authorization: `Bearer ${issued!.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'attacker@evil.test' }),
      }),
      { db, defaultIssuer: 'https://idp.clean.test' },
    );
    expect(replayRes?.status).toBe(410);
    expect(((await replayRes!.json()) as { error: { code: string } }).error.code).toBe('BOOTSTRAP_CLOSED');

    // 5. ensureToken on already-bootstrapped VPS returns null
    expect(await VpsBootstrapOwner.ensureToken(db)).toBeNull();
  });
});
