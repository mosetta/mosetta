import { SqlProjectDeletion, PROJECT_DELETION_SCHEMA_SQL } from '../../tenancy/src/sqlProjectDeletion';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectInvitationsClient } from '../../identity/src/client/invitations';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { exportJWK, generateKeyPair } from 'jose';
import { CurrentIdentity, CurrentProjectAccess, IdentityError, ProjectCataloguePolicy } from '../../identity/src/identity';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations';
import { SqlRegistry } from '../../tenancy/src/sql';
import type { ISqlDatabase } from '../../tenancy/src/sql';
import { SqlProjectResourceCatalogues } from '../../tenancy/src/resources/sqlCatalogue';
import { SqlIdentitySessions } from '../../tenancy/src/identity/sqlSessions';
import { SqlProjectRoleStore } from '../../tenancy/src/sqlRoles';
import { ProjectRoleChanges } from '../../tenancy/src/roleChanges';
import { InvitationAuthority } from '../../tenancy/src/invitations/authority';
import { SqlProjectInvitations } from '../../tenancy/src/invitations/sqlInvitations';
import { PermissionCatalogue } from '../../content/src/permissionCatalogue';
import { identityRuntimeOf } from '../../cloudflare/src/identity/runtime';
import { invitationRuntimeOf } from '../../cloudflare/src/identity/invitationRuntime';
import type { IIdentityEnv } from '../../cloudflare/src/identity/identityConfig';
import authWorker from '../../cloudflare/src/authWorker';
import { IdentityInvitationHttp } from '../../cloudflare/src/identity/invitationHttp';
import { d1Like } from './sqlite';

const dbs: DatabaseSync[] = [];
const temporaryFiles: string[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) {
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('PRAGMA integrity_check').get()!.integrity_check).toBe('ok');
    db.close();
  }
  for (const file of temporaryFiles.splice(0)) fs.rmSync(file, { force: true });
});
const catalogue = new PermissionCatalogue();
const operations = catalogue.entries();
async function fixture(ttlMs?: number, filename?: string) {
  const db = new DatabaseSync(filename ?? ':memory:'); dbs.push(db); db.exec('PRAGMA foreign_keys = ON');
  db.exec('CREATE TABLE _mosetta_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const step of REGISTRY_MIGRATIONS) {
    db.exec(step.sql); db.prepare('INSERT INTO _mosetta_migrations VALUES (?, ?)').run(step.name, 'fixture');
  }
  const sql = d1Like(db); const registry = new SqlRegistry(sql);
  const issuer = await registry.signIn({ issuer: 'https://oidc.fixture.invalid', subject: 'first', login: '<Issuer>' });
  const receiver = await registry.signIn({ issuer: 'https://oidc.fixture.invalid', subject: 'second', login: 'Recipient' });
  await registry.setProjectLimit(issuer, 10);
  const made = await registry.create({ owner: issuer, subdomain: 'invited-project', status: 'active' });
  if (!made.ok) throw new Error('project fixture');
  const projectId = made.project.id;
  const sourceKey = 'c'.repeat(64); const catalogues = new SqlProjectResourceCatalogues(sql);
  await catalogues.bindSource(projectId, (await catalogues.source(projectId)).sourceGeneration, sourceKey);
  const keys = { keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'invitation-fixture' }] };
  const origin = 'https://identity.fixture.invalid';
  const binding = { snapshot: async (personId: string) => {
    const materialized = await catalogues.materialize(await catalogues.source(projectId), sourceKey, operations, Date.now(), Date.now() + 60_000);
    const state = await registry.roleState(projectId, [personId]); if (!state) throw new Error('role fixture');
    const { RolePolicy } = await import('../../identity/src/authorization/policy');
    return { projectId, accessRevision: state.revision, catalogue: materialized.witness, scopeIds: state.scopeIds, operations,
      may: new RolePolicy(projectId, state.roles, state.scopeIds, operations).expand(state.members.filter((m) => m.userId === personId).map(({ roleId }) => ({ roleId }))),
      checkedAtMs: materialized.checkedAtMs, expiresAtMs: materialized.expiresAtMs };
  }, mutationSnapshot: async (personId: string) => binding.snapshot(personId), consentTemplates: () => Promise.resolve([]), browserOrigin: () => Promise.resolve(true) };
  const env = { REGISTRY_DATABASE: sql, IDENTITY_ISSUER: origin, IDENTITY_AUDIENCE: 'mosetta:invitation-fixture', IDENTITY_SIGNING_KEYS: JSON.stringify(keys), IDENTITY_ACTIVE_KID: 'invitation-fixture', PROJECT_AUTHORIZATION: binding,
    OIDC_ISSUER: 'https://oidc.fixture.invalid', OIDC_CLIENT_ID: 'fixture-client', OIDC_CLIENT_SECRET: 'synthetic-fixture-secret', VERIFIED_PROVIDER_IDENTITIES: { read: () => Promise.resolve([]) },
    BROWSER_SESSIONS: { idFromName: () => ({}), get: () => ({}) }, ...(ttlMs ? { INVITATION_TTL_SECONDS: String(ttlMs / 1000) } : {}) } as unknown as IIdentityEnv;
  const runtime = identityRuntimeOf(env);
  const one = await runtime.manager.open({ personId: issuer.id, kind: 'session', label: 'Issuer' });
  const two = await runtime.manager.open({ personId: receiver.id, kind: 'session', label: 'Receiver' });
  let hook: (() => void) | undefined; let lost = false;
  const hooked: ISqlDatabase = { prepare: (...args) => sql.prepare(...args), batch: async (statements) => {
    hook?.(); hook = undefined;
    const result = await sql.batch(statements);
    if (lost) {
      lost = false; throw new Error('Unknown committed SQL reply');
    } return result;
  } };
  // A fixed signed credential Root adapter; hooks change primary rows after its fresh read.
  const port = (token: string, dbPort: ISqlDatabase = hooked) => {
    const sessions = new SqlIdentitySessions(dbPort);
    const identity = new CurrentIdentity(sessions, sessions);
    const current = new CurrentProjectAccess(sessions, sessions, { read: async (id) => binding.snapshot(id) });
    return new SqlProjectInvitations(dbPort, new InvitationAuthority(async (challenge) => {
      const proof = await runtime.verifier.verify(token); const result = await current.readForMutation(proof, challenge.projectId);
      return { origin: await identity.read(proof), ceiling: result.current.may, operations,
        check: { proof, catalogue: result.catalogue, accessRevision: result.current.accessRevision, checkedAtMs: result.current.checkedAtMs,
          decisionDeadlineMs: result.current.expiresAtMs, sourceDeadlineMs: result.sourceExpiresAtMs, cacheable: result.current.cacheable,
          ceilingDigest: await ProjectCataloguePolicy.hash(JSON.stringify(result.current.may)) } };
    }), ttlMs);
  };
  const first = port(one.accessToken); const second = port(two.accessToken);
  const revision = () => Number(db.prepare('SELECT revision FROM project_access_versions WHERE project_id = ?').get(projectId)!.revision);
  const create = (roleIds = ['editor']) => first.create(projectId, revision(), roleIds);
  const accept = async (secret: string) => {
    const view = await second.view(secret); return second.accept(secret, { id: view.id, revision: view.revision, receiverId: receiver.id });
  };
  return { db, sql, registry, runtime, env, origin, issuer, receiver, projectId, one, two, first, second, port, revision, create, accept,
    hook: (fn: () => void) => {
      hook = fn;
    }, lose: () => {
      lost = true;
    } };
}

describe('durable project invitation primary transaction', () => {
  it('shows a hash-only one-use link, accepts a verified nonmember, and never restores revoked roles on revisit', async () => {
    const f = await fixture(); const made = await f.create();
    expect(JSON.stringify(f.db.prepare('SELECT * FROM project_invitations').all())).not.toContain(made.secret);
    const list = await f.first.list(f.projectId); expect(list.invitations[0].roleIds).toEqual(['editor']);
    expect(JSON.stringify(list)).not.toMatch(/secret_hash|origin_json|ceiling|token/);
    const view = await f.second.view(made.secret); expect(view.receiverId).toBe(f.receiver.id);
    expect(await f.accept(made.secret)).toEqual({ accepted: true, repeated: false });
    f.db.prepare('DELETE FROM grants WHERE project_id = ? AND user_id = ?').run(f.projectId, f.receiver.id);
    expect(await f.second.accept(made.secret, { id: view.id, revision: view.revision, receiverId: f.receiver.id })).toEqual({ accepted: true, repeated: true });
    expect(f.db.prepare('SELECT * FROM grants WHERE user_id = ?').all(f.receiver.id)).toEqual([]);
  });
  it('includes live pending role references and refuses role deletion without counting an invitation as an owner', async () => {
    const f = await fixture(); const made = await f.create(); const state = (await new SqlProjectRoleStore(f.sql).read(f.projectId, [f.issuer.id]))!;
    expect(state.invitations).toEqual([{ id: made.id, roleIds: ['editor'] }]);
    expect(new ProjectRoleChanges(state, operations).plan({ userId: f.issuer.id }, { do: 'delete', roleId: 'editor' })).toMatchObject({ ok: false, code: 'ROLE_IN_USE' });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM grants WHERE role_id = \'owner\'').get()!.n).toBe(1);
  });
  it('rejects stale displayed revisions and simultaneous acceptors; grants only one person', async () => {
    const f = await fixture(); const made = await f.create(); const view = await f.second.view(made.secret);
    const results = await Promise.allSettled([f.second.accept(made.secret, { id: made.id, revision: view.revision, receiverId: f.receiver.id }), f.first.accept(made.secret, { id: made.id, revision: view.revision, receiverId: f.issuer.id })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM project_invitations WHERE state = \'accepted\'').get()!.n).toBe(1);
  });
  it.each(['session', 'identity', 'roles', 'source', 'status'])('rechecks %s changes inside the consuming SQL transaction', async (change) => {
    const f = await fixture(); const made = await f.create(); const view = await f.second.view(made.secret);
    f.hook(() => {
      if (change === 'session') f.db.prepare('UPDATE identity_sessions SET revoked_at = 1 WHERE id = ?').run(f.one.sessionId);
      if (change === 'identity') f.db.prepare('DELETE FROM identities WHERE user_id = ?').run(f.issuer.id);
      if (change === 'roles') f.db.prepare('UPDATE project_access_versions SET revision = revision + 1 WHERE project_id = ?').run(f.projectId);
      if (change === 'source') f.db.prepare('UPDATE project_resource_catalogues SET source_generation = source_generation + 1 WHERE project_id = ?').run(f.projectId);
      if (change === 'status') f.db.prepare('UPDATE projects SET status = \'suspended\' WHERE id = ?').run(f.projectId);
    });
    await expect(f.second.accept(made.secret, { id: made.id, revision: view.revision, receiverId: f.receiver.id })).rejects.toBeInstanceOf(IdentityError);
    expect(f.db.prepare('SELECT state FROM project_invitations').get()!.state).toBe('pending');
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM grants WHERE user_id = ?').get(f.receiver.id)!.n).toBe(0);
  });
  it('does not truncate the intent at natural origin expiry and allows a new trusted current catalogue generation', async () => {
    const f = await fixture(); const made = await f.create();
    f.db.prepare('UPDATE identity_sessions SET expires_at = created_at + 1 WHERE id = ?').run(f.one.sessionId);
    f.db.prepare('UPDATE project_resource_catalogues SET source_generation = source_generation + 1 WHERE project_id = ?').run(f.projectId);
    expect(await f.accept(made.secret)).toEqual({ accepted: true, repeated: false });
  });
  it('does not retry an unknown commit reply and revisits without a second grant', async () => {
    const f = await fixture(); const made = await f.create(); const view = await f.second.view(made.secret); f.lose();
    await expect(f.second.accept(made.secret, { id: made.id, revision: view.revision, receiverId: f.receiver.id })).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    expect(f.db.prepare('SELECT state FROM project_invitations').get()!.state).toBe('accepted');
    expect(await f.accept(made.secret)).toMatchObject({ repeated: true });
  });
  it('rolls back consume and access revision when membership insertion fails', async () => {
    const f = await fixture(); const made = await f.create(); const before = f.revision();
    f.db.exec('CREATE TRIGGER fail_invitation_grant BEFORE INSERT ON grants BEGIN SELECT RAISE(ABORT, \'fixture failure\'); END');
    await expect(f.accept(made.secret)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    expect(f.revision()).toBe(before); expect(f.db.prepare('SELECT state FROM project_invitations').get()!.state).toBe('pending');
  });
  it('revokes links, reports expiry, and retains history against project deletion', async () => {
    const f = await fixture(); const made = await f.create(); await f.first.revoke(f.projectId, f.revision(), made.id);
    await expect(f.accept(made.secret)).rejects.toBeInstanceOf(IdentityError);
    expect(() => f.db.prepare('DELETE FROM project_invitations').run()).toThrow(/retained/);
    expect(() => f.db.prepare('DELETE FROM projects WHERE id = ?').run(f.projectId)).toThrow();
  });
  it('preserves wildcard requirements: finite programmes cannot invite universal Owner', async () => {
    const f = await fixture(); const finite = operations.map(({ name }) => ({ projectId: f.projectId, permission: name, scopeId: 'common' }));
    const program = await f.runtime.manager.open({ personId: f.issuer.id, kind: 'program', label: 'Finite', grant: { id: crypto.randomUUID(), ceiling: finite } });
    await expect(f.port(program.accessToken).create(f.projectId, f.revision(), ['owner'])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const made = await f.create(); const view = await f.second.view(made.secret);
    await expect(f.port(program.accessToken).accept(made.secret, { id: made.id, revision: view.revision, receiverId: f.issuer.id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('expires pending links independently and releases their role references', async () => {
    const f = await fixture(1000); const made = await f.create();
    expect(made.expiresAtMs - Date.now()).toBeLessThanOrEqual(1000);
    await new Promise((resolve) => setTimeout(resolve, 1050));
    expect((await f.first.list(f.projectId)).invitations[0].state).toBe('expired');
    expect((await new SqlProjectRoleStore(f.sql).read(f.projectId))!.invitations).toEqual([]);
    await expect(f.accept(made.secret)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });
  it('checks the receiving original family at the same SQL acceptance point', async () => {
    const f = await fixture(); const made = await f.create(); const view = await f.second.view(made.secret);
    f.hook(() => f.db.prepare('UPDATE identity_sessions SET revoked_at = 1 WHERE id = ?').run(f.two.sessionId));
    await expect(f.second.accept(made.secret, { id: made.id, revision: view.revision, receiverId: f.receiver.id })).rejects.toBeInstanceOf(IdentityError);
    expect(f.db.prepare('SELECT state FROM project_invitations').get()!.state).toBe('pending');
  });
  it('keeps the finite issuing floor when an offered role grows and rejects a revoked programme ancestor', async () => {
    const f = await fixture();
    const finite = ['roles.assign', 'content.read', 'content.edit', 'content.publish'].map((permission) => ({ projectId: f.projectId, permission, scopeId: 'common' }));
    const rootId = crypto.randomUUID();
    const program = await f.runtime.manager.open({ personId: f.issuer.id, kind: 'program', label: 'Finite', grant: { id: rootId, ceiling: finite } });
    const port = f.port(program.accessToken); const made = await port.create(f.projectId, f.revision(), ['editor']);
    f.db.prepare('UPDATE project_roles SET allowances = json_insert(allowances, \'$[#]\', json(?)) WHERE project_id = ? AND id = \'editor\'')
      .run(JSON.stringify({ permission: 'content.delete', scopeId: 'common' }), f.projectId);
    f.db.prepare('UPDATE project_access_versions SET revision = revision + 1 WHERE project_id = ?').run(f.projectId);
    await expect(f.accept(made.secret)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // The original definition is restored, but an explicitly revoked origin still cannot issue its intent.
    f.db.prepare('UPDATE project_roles SET allowances = ? WHERE project_id = ? AND id = \'editor\'').run(JSON.stringify(catalogue.initialRoles(f.projectId)[1].allowances), f.projectId);
    const view = await f.second.view(made.secret);
    f.hook(() => f.db.prepare('UPDATE identity_grants SET revoked_at = 1 WHERE id = ?').run(rootId));
    await expect(f.second.accept(made.secret, { id: made.id, revision: view.revision, receiverId: f.receiver.id })).rejects.toBeInstanceOf(IdentityError);
    expect(f.db.prepare('SELECT state FROM project_invitations').get()!.state).toBe('pending');
  });
  it('accepts a finite programme intent after natural expiry, but checks every delegated ancestor for explicit revocation', async () => {
    const f = await fixture();
    const finite = ['roles.assign', 'content.read', 'content.edit', 'content.publish'].map((permission) => ({ projectId: f.projectId, permission, scopeId: 'common' }));
    const rootId = crypto.randomUUID();
    const program = await f.runtime.manager.open({ personId: f.issuer.id, kind: 'program', label: 'Finite', grant: { id: rootId, ceiling: finite } });
    const made = await f.port(program.accessToken).create(f.projectId, f.revision(), ['editor']);
    f.db.prepare('UPDATE identity_sessions SET expires_at = created_at + 1 WHERE id = ?').run(program.sessionId);
    f.db.prepare('UPDATE identity_grants SET expires_at = issued_at + 1 WHERE id = ?').run(rootId);
    expect(await f.accept(made.secret)).toMatchObject({ accepted: true, repeated: false });
    const first = await f.runtime.delegation.issue(f.one.accessToken, { via: 'fixture:api', projects: [{ projectId: f.projectId }] });
    const second = await f.runtime.delegation.issue(first.accessToken, { via: 'fixture:service', projects: [{ projectId: f.projectId }] });
    const next = await f.port(second.accessToken).create(f.projectId, f.revision(), ['editor']);
    const ancestor = (await f.runtime.verifier.verify(first.accessToken)).grantId!;
    const view = await f.second.view(next.secret);
    f.hook(() => f.db.prepare('UPDATE identity_grants SET revoked_at = 1 WHERE id = ?').run(ancestor));
    await expect(f.second.accept(next.secret, { id: next.id, revision: view.revision, receiverId: f.receiver.id })).rejects.toBeInstanceOf(IdentityError);
    const audit = f.db.prepare('SELECT * FROM project_invitation_audit').all();
    expect(audit).toHaveLength(2); expect(JSON.stringify(audit)).not.toContain(next.secret); expect(Object.keys(audit[0])).not.toContain('secret_hash');
  });
  it('linearizes two independent SQLite writers with no duplicate acceptance or partial grants', async () => {
    const filename = path.join(os.tmpdir(), 'mosetta-invitation-' + crypto.randomUUID() + '.sqlite'); temporaryFiles.push(filename);
    const f = await fixture(undefined, filename); const made = await f.create(); const view = await f.second.view(made.secret);
    const other = new DatabaseSync(filename); dbs.push(other); other.exec('PRAGMA foreign_keys = ON');
    const first = f.second.accept(made.secret, { id: made.id, revision: view.revision, receiverId: f.receiver.id });
    const competing = f.port(f.one.accessToken, d1Like(other)).accept(made.secret, { id: made.id, revision: view.revision, receiverId: f.issuer.id });
    expect((await Promise.allSettled([first, competing])).filter((one) => one.status === 'fulfilled')).toHaveLength(1);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM project_invitations WHERE state = \'accepted\'').get()!.n).toBe(1);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM grants WHERE role_id = \'editor\'').get()!.n).toBe(1);
  });
  it('uses the public client through protected Root HTTP for list/create/revoke and never retries an unknown reply', async () => {
    const f = await fixture();
    const client = new ProjectInvitationsClient((input, init) => {
      const headers = new Headers(init?.headers); headers.set('authorization', 'Bearer ' + f.one.accessToken);
      return authWorker.fetch(new Request(typeof input === 'string' ? input : input instanceof URL ? input : input.url, { ...init, headers }), f.env);
    });
    const endpoint = f.origin + '/v1/invitations?projectId=' + f.projectId;
    const made = await client.create(endpoint, f.revision(), ['editor']);
    expect(new URL(made.url).pathname).toBe('/invite');
    const list = await client.list(endpoint); expect(list.invitations[0]).toMatchObject({ id: made.id, roleIds: ['editor'], state: 'pending' });
    await client.revoke(endpoint, list.revision, made.id);
    expect((await client.list(endpoint)).invitations[0].state).toBe('revoked');
    let sends = 0;
    const unknown = new ProjectInvitationsClient(() => {
      sends += 1; return Promise.reject(new Error('Unknown reply'));
    });
    await expect(unknown.create(endpoint, f.revision(), ['editor'])).rejects.toThrow('Unknown reply'); expect(sends).toBe(1);
  });
  it.each(['pending', 'revoked', 'accepted'])('vetoes project deletion before status/R2 for retained %s invitation history', async (state) => {
    const f = await fixture(); const made = await f.create();
    if (state === 'revoked') await f.first.revoke(f.projectId, f.revision(), made.id);
    if (state === 'accepted') await f.accept(made.secret);
    const source = await (f.env.PROJECT_AUTHORIZATION as import('../../host-platform/src/host-platform').IProjectAuthorizationBinding).mutationSnapshot!(f.issuer.id, f.projectId);
    const proof = await f.runtime.verifier.verify(f.one.accessToken);
    const schema = (await f.sql.prepare(PROJECT_DELETION_SCHEMA_SQL).first<{ schema_json: string }>())!.schema_json;
    const deletion = new SqlProjectDeletion(f.sql, () => Promise.resolve({ proof, catalogue: source.catalogue!, accessRevision: source.accessRevision,
      checkedAtMs: source.checkedAtMs, sourceDeadlineMs: source.expiresAtMs, decisionDeadlineMs: source.checkedAtMs + 10000,
      cacheable: true, ceilingDigest: 'd'.repeat(64) }), schema);
    expect(await deletion.begin(f.projectId)).toBe(false);
    expect(f.db.prepare('SELECT status FROM projects WHERE id = ?').get(f.projectId)!.status).toBe('active');
  });
  it('allows TTL0 as one fresh decision while preserving the source and original pass deadlines', async () => {
    const f = await fixture(); const env = { ...f.env, AUTHORIZATION_TTL_MS: '0' };
    const issuer = invitationRuntimeOf(env, f.one.accessToken); const receiver = invitationRuntimeOf(env, f.two.accessToken);
    const made = await issuer.create(f.projectId, f.revision(), ['editor']);
    const view = await receiver.view(made.secret);
    expect(await receiver.accept(made.secret, { id: made.id, revision: view.revision, receiverId: f.receiver.id })).toMatchObject({ accepted: true });
    expect(f.db.prepare('SELECT state FROM project_invitations').get()!.state).toBe('accepted');
  });
  it('denies serialized authority handles and any attempt to change their exact intent', () => {
    const authority = new InvitationAuthority(() => {
      throw new Error('no adapter');
    });
    expect(() => authority.consume({}, { projectId: 'project', action: 'accept', input: '{}' })).toThrow(IdentityError);
  });
  it('uses the actual default Root entrypoint and signed access, then renders escaped explicit acceptance with no secret in returnTo', async () => {
    const f = await fixture();
    f.db.prepare('UPDATE project_roles SET title = ? WHERE project_id = ? AND id = \'editor\'').run('<img src=x onerror=alert(1)>', f.projectId);
    f.db.prepare('UPDATE project_access_versions SET revision = revision + 1 WHERE project_id = ?').run(f.projectId);
    const response = await authWorker.fetch(new Request(f.origin + '/v1/invitations?projectId=' + f.projectId, { method: 'POST', headers: { authorization: 'Bearer ' + f.one.accessToken, 'content-type': 'application/json' }, body: JSON.stringify({ do: 'create', revision: f.revision(), roleIds: ['editor'] }) }), f.env);
    expect(response.status).toBe(200); const made = await response.json() as { id: string; url: string }; const secret = new URL(made.url).searchParams.get('secret')!;
    const controller = new IdentityInvitationHttp(f.origin, (token) => invitationRuntimeOf(f.env, token));
    const first = (await controller.handle(new Request(made.url)))!; expect(first.status).toBe(303); expect(first.headers.get('location')).toBe(f.origin + '/invite');
    expect(first.headers.get('referrer-policy')).toBe('no-referrer');
    const cookie = first.headers.get('set-cookie')!.split(';')[0];
    const anonymous = (await controller.handle(new Request(f.origin + '/invite', { headers: { cookie } })))!;
    expect(anonymous.headers.get('location')).toBe(f.origin + '/start?return=' + encodeURIComponent(f.origin + '/invite'));
    expect(anonymous.headers.get('location')).not.toContain(secret);
    const view = await f.second.view(secret);
    const browser = new IdentityInvitationHttp(f.origin, (token) => invitationRuntimeOf(f.env, token), { access: () => Promise.resolve(f.two.accessToken) });
    const page = (await browser.handle(new Request(f.origin + '/invite', { headers: { cookie } })))!;
    const html = await page.text(); expect(html).toContain('Accept project roles'); expect(html).toContain('&lt;img'); expect(html).not.toContain('<img'); expect(html).not.toContain(secret); expect(page.headers.get('referrer-policy')).toBe('same-origin');
    expect(page.headers.get('content-security-policy')).toContain('default-src \'none\'');
    expect(page.headers.get('content-security-policy')).not.toContain('form-action');
    const body = new URLSearchParams({ id: view.id, revision: String(view.revision), receiverId: view.receiverId });
    for (const origin of ['null', 'https://attacker.invalid']) expect((await browser.handle(new Request(f.origin + '/invite', { method: 'POST', headers: { origin, cookie, 'content-type': 'application/x-www-form-urlencoded' }, body })))!.status).toBe(403);
    const accepted = (await authWorker.fetch(new Request(f.origin + '/invite', { method: 'POST', headers: { authorization: 'Bearer ' + f.two.accessToken, origin: f.origin, cookie, 'content-type': 'application/x-www-form-urlencoded' }, body }), f.env));
    expect(accepted.status).toBe(200); expect(f.db.prepare('SELECT state FROM project_invitations').get()!.state).toBe('accepted');
  });
});
