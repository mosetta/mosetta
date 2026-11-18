import { DatabaseSync } from 'node:sqlite';
import { exportJWK, generateKeyPair } from 'jose';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, DEVICE_GRANT,
  IdentityAuthorizationCodes, IdentityAuthorizationRequests, IdentityAuthorizationService, IdentityCodeExchange,
  IdentityDeviceAuthorizations, IdentityOAuthClients, IdentityOAuthHttp, IdentityProgramTokens, IdentitySessionManager,
  MemoryIdentityAuthorizationRequests, MemoryIdentityCodes, MemoryIdentityDevices, MemoryIdentityOAuthClients, MemoryIdentitySessions } from '../../identity/src/identity';
import { REGISTRY_MIGRATIONS, SqlIdentityAuthorizationRequests, SqlIdentityCodes, SqlIdentityDevices, SqlIdentityOAuthClients,
  SqlIdentitySessions, SqlRegistry } from '../../tenancy/src/tenancy';
import { IdentityDeviceHttp } from '../../cloudflare/src/identity/deviceHttp';
import { d1Like } from '../tenancy/sqlite';

export async function deviceFixture(sql = false, origin = 'https://root.test') {
  let now = 1_800_000_000;
  const clock = () => now;
  const raw = sql ? new DatabaseSync(':memory:') : null;
  for (const migration of raw ? REGISTRY_MIGRATIONS : []) raw!.exec(migration.sql);
  // Keep the primary SQL wall clock and the injected Root clock in the same test timeline.
  // The production parent/approval predicates still execute unchanged, including expiry checks.
  raw?.function('strftime', { varargs: true }, (format, selector) => {
    if (selector !== 'now') throw new Error('Unexpected device fixture SQL clock input');
    if (format === '%s') return String(now);
    if (format === '%f') return (now % 60).toString().padStart(2, '0') + '.000';
    throw new Error('Unexpected device fixture SQL clock format');
  });
  const db = raw ? d1Like(raw) : null;
  const personId = db ? (await new SqlRegistry(db).signIn({ issuer: 'https://idp.test', subject: 'actual-subject', login: 'Alice' })).id : 'alice';
  const sessions = db ? new SqlIdentitySessions(db) : new MemoryIdentitySessions();
  const keys = new AccessKeyRepository({ keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'device' }] }, 'device');
  const policy = new AccessPassPolicy({ issuer: origin, audience: 'installation' });
  const manager = new IdentitySessionManager(policy, keys, sessions, clock);
  const verifier = new AccessPassVerifier(policy, keys, clock);
  const root = await manager.open({ personId, kind: 'session', label: 'Root browser' });
  const requests = new IdentityAuthorizationRequests(db ? new SqlIdentityAuthorizationRequests(db) : new MemoryIdentityAuthorizationRequests(), clock);
  const codes = new IdentityAuthorizationCodes(db ? new SqlIdentityCodes(db) : new MemoryIdentityCodes(), clock);
  const clients = new IdentityOAuthClients(db ? new SqlIdentityOAuthClients(db) : new MemoryIdentityOAuthClients(), clock);
  const may = [{ projectId: 'project', permission: 'content.read', scopeId: 'blog' }];
  const current = new CurrentProjectAccess(sessions, sessions, { read: (_id, projectId) => Promise.resolve({ projectId, accessRevision: 1,
    scopeIds: ['common', 'blog'], may, operations: [{ name: 'content.read', target: 'resource' as const }], checkedAtMs: now * 1000, expiresAtMs: now * 1000 + 10_000 }) }, () => now * 1000);
  const authorization = new IdentityAuthorizationService(verifier, new CurrentIdentity(sessions, sessions, () => now * 1000), requests, clients, codes, current,
    { browser: () => Promise.resolve(false), templates: () => Promise.resolve([{ id: 'reader', name: 'Blog reader', projectId: 'project', projectName: 'Project', may }]) });
  const programs = new IdentityProgramTokens(clients, new IdentityCodeExchange(codes, sessions, manager, clock), sessions, manager);
  const store = db ? new SqlIdentityDevices(db) : new MemoryIdentityDevices();
  const devices = new IdentityDeviceAuthorizations(origin, store, clients, authorization, programs, codes, clock);
  const oauth = new IdentityOAuthHttp(origin, clients, programs, clock, devices);
  const browser = new IdentityDeviceHttp(origin, devices);
  const client = await clients.register({ name: 'Mosetta CLI', redirectUris: [origin + '/device/complete'], grantTypes: ['authorization_code', 'refresh_token', DEVICE_GRANT] });
  const verifierText = 'v'.repeat(43);
  const challenge = await IdentityAuthorizationCodes.challenge(verifierText);
  const start = () => devices.start({ clientId: client.id, challenge });
  const approve = async (userCode: string) => {
    const verify = new URL(await devices.verification(userCode));
    const nonce = verify.searchParams.get('request')!;
    await authorization.view(nonce, root.accessToken);
    return new URL(await authorization.approve(nonce, root.accessToken, ['reader']));
  };
  return { origin, raw, db, personId, root, manager, sessions, verifier, clients, client, codes, requests, programs, authorization, devices, store, oauth, browser,
    start, approve, challenge, verifierText, may, now: () => now, advance: (seconds: number) => {
      now += seconds;
    }, close: () => raw?.close() };
}
