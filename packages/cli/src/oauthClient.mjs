import { createHash, randomBytes } from 'node:crypto';
import { cloudApiOrigins, credentialPath, readCredential, requireReady, withCredentialLock, writeCredential } from './oauthCredentials.mjs';

export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
export function originOf(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('login: an installation must be an HTTPS origin');
  return url.origin;
}

/** Syntax only. Root and each resource verify the actual signature/current authority. */
export function accessPass(value, issuer, { program = false, now = Date.now() } = {}) {
  if (typeof value !== 'string' || value.length > 16_384 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) return false;
  try {
    const [head, body] = value.split('.').slice(0, 2).map((one) => JSON.parse(Buffer.from(one, 'base64url').toString('utf8')));
    return body.v === 1 && head.typ === 'mosetta-access+jwt' && head.alg === 'ES256' && body.iss === issuer
      && ['session', 'program', 'delegated'].includes(body.kind) && (!program || body.kind === 'program')
      && Number.isSafeInteger(body.exp) && body.exp * 1000 > now;
  } catch { return false; }
}

async function json(fetchImpl, url, init = {}) {
  const response = await fetchImpl(url, { ...init, redirect: 'manual', credentials: 'omit', signal: init.signal ?? AbortSignal.timeout(30_000) });
  if (response.status >= 300 && response.status < 400) throw new Error('login: OAuth redirects are not accepted');
  const text = await response.text();
  if (text.length > 65_536) throw new Error('login: OAuth response is too large');
  let value;
  try { value = JSON.parse(text); } catch { throw new Error('login: OAuth response was not JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('login: invalid OAuth response');
  return { response, value };
}

export async function discover(installation, fetchImpl = fetch) {
  const origin = originOf(installation);
  const resource = await json(fetchImpl, origin + '/.well-known/oauth-protected-resource/mcp');
  if (!resource.response.ok || resource.value.resource !== origin + '/mcp'
    || !Array.isArray(resource.value.authorization_servers) || resource.value.authorization_servers.length !== 1) throw new Error('login: installation has no unambiguous Root issuer');
  const issuer = originOf(resource.value.authorization_servers[0]);
  const metadata = await json(fetchImpl, issuer + '/.well-known/oauth-authorization-server');
  const expected = { issuer, token_endpoint: issuer + '/token', registration_endpoint: issuer + '/register', device_authorization_endpoint: issuer + '/device_authorization' };
  if (!metadata.response.ok || Object.entries(expected).some(([key, value]) => metadata.value[key] !== value)
    || !metadata.value.grant_types_supported?.includes(DEVICE_GRANT) || !metadata.value.code_challenge_methods_supported?.includes('S256')) throw new Error('login: Root OAuth metadata does not match the pinned issuer');
  return { installation: origin, ...expected };
}

export function form(fields) {
  return { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) };
}

function tokens(value, issuer, now, oldEnd = null) {
  if (value.token_type !== 'Bearer' || !accessPass(value.access_token, issuer, { program: true, now })
    || typeof value.refresh_token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.refresh_token)
    || !Number.isSafeInteger(value.expires_in) || value.expires_in <= 0 || value.expires_in > 600
    || !Number.isSafeInteger(value.session_expires_at) || value.session_expires_at * 1000 <= now
    || value.session_expires_at * 1000 > now + 30 * 86400_000
    || oldEnd !== null && value.session_expires_at * 1000 > oldEnd) throw new Error('login: invalid program token response; start a new login');
  return { accessToken: value.access_token, refreshToken: value.refresh_token,
    accessExpiresAt: Math.min(now + value.expires_in * 1000, value.session_expires_at * 1000), sessionExpiresAt: value.session_expires_at * 1000 };
}

async function registeredClient(metadata, label, fetchImpl, file, obsolete) {
  const load = async () => {
    const saved = file ? readCredential(file) : null;
    if (saved?.issuer === metadata.issuer && saved.installation === metadata.installation && saved.label === label
      && typeof saved.clientId === 'string' && saved.clientId && saved.clientId !== obsolete) return saved.clientId;
    const registered = await json(fetchImpl, metadata.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: label, redirect_uris: [metadata.issuer + '/device/complete'], token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token', DEVICE_GRANT], response_types: ['code'] }) });
    const clientId = registered.value.client_id;
    if (registered.response.status !== 201 || typeof clientId !== 'string' || !clientId) throw new Error('login: Root did not register the CLI');
    if (file) writeCredential(file, { version: 2, installation: metadata.installation, issuer: metadata.issuer, label, clientId });
    return clientId;
  };
  return file ? withCredentialLock(file, load) : load();
}

export async function deviceLogin(metadata, { label, fetchImpl = fetch, log, open, sleep, now = Date.now, destinations = [metadata.installation], registrationFile = null }) {
  let clientId = await registeredClient(metadata, label, fetchImpl, registrationFile, null);
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const start = () => json(fetchImpl, metadata.device_authorization_endpoint, form({ client_id: clientId, code_challenge: challenge, code_challenge_method: 'S256' }));
  let started = await start();
  if (registrationFile && [400, 401].includes(started.response.status) && ['invalid_client', 'invalid_grant'].includes(started.value.error)) {
    clientId = await registeredClient(metadata, label, fetchImpl, registrationFile, clientId);
    started = await start();
  }
  const value = started.value;
  if (!started.response.ok || !/^[A-Za-z0-9_-]{43}$/.test(value.device_code) || !/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(value.user_code)
    || value.verification_uri !== metadata.issuer + '/device' || value.verification_uri_complete !== metadata.issuer + '/device?user_code=' + value.user_code
    || !Number.isSafeInteger(value.expires_in) || value.expires_in < 1 || value.expires_in > 600
    || !Number.isSafeInteger(value.interval) || value.interval < 5 || value.interval > 60) throw new Error('login: Root returned an invalid device authorization');
  log(`Open ${value.verification_uri} and enter ${value.user_code}. Approve only the access this CLI needs.`);
  open(value.verification_uri_complete);
  const deadline = now() + value.expires_in * 1000;
  let interval = value.interval;
  while (now() < deadline) {
    await sleep(interval * 1000);
    if (now() >= deadline) break;
    // Transport failure, redirects or malformed/unknown token replies abort. Only explicit
    // authorization_pending/slow_down replies allow another request with this device secret.
    const polled = await json(fetchImpl, metadata.token_endpoint, form({ grant_type: DEVICE_GRANT, client_id: clientId, device_code: value.device_code, code_verifier: verifier }));
    if (polled.response.ok) return { version: 2, installation: metadata.installation, issuer: metadata.issuer,
      clientId, destinations: [...new Set(destinations.map(originOf))], state: 'ready', ...tokens(polled.value, metadata.issuer, now()) };
    if (polled.response.status === 400 && polled.value.error === 'authorization_pending') continue;
    if (polled.response.status === 400 && polled.value.error === 'slow_down') { interval += 5; continue; }
    throw new Error('login: device authorization did not finish; start a new login');
  }
  throw new Error('login: device authorization expired; start a new login');
}

/** Accepts either a raw Mosetta JWT access pass or a one-line JSON program key bundle. */
export function unwrapEnvToken(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return trimmed;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.access_token === 'string') {
      return parsed.access_token.trim();
    }
  } catch { /* fall through to syntax failure */ }
  return '';
}

export async function currentToken(installation, { env, dir, fetchImpl = fetch, now = Date.now, destination = installation, authOrigins, lockOptions } = {}) {
  const metadata = await discover(installation, fetchImpl);
  const target = originOf(destination);
  if (env.MOSETTA_TOKEN) {
    const envToken = unwrapEnvToken(env.MOSETTA_TOKEN);
    if (!accessPass(envToken, metadata.issuer, { now: now() })) throw new Error('login: MOSETTA_TOKEN must be a current Mosetta access pass for this Root');
    const known = cloudApiOrigins[metadata.installation] ? [metadata.installation, cloudApiOrigins[metadata.installation]] : [];
    const saved = readCredential(credentialPath(dir, metadata.installation));
    const persisted = saved?.installation === metadata.installation && saved?.issuer === metadata.issuer && Array.isArray(saved.destinations) ? saved.destinations : [];
    const cliExplicit = Array.isArray(authOrigins) && authOrigins.length > 0
      ? authOrigins.map((one) => originOf(String(one).trim()))
      : null;
    const explicit = cliExplicit ?? (env.MOSETTA_AUTH_ORIGINS ? env.MOSETTA_AUTH_ORIGINS.split(',').map((one) => originOf(one.trim())) : []);
    const destinations = [...new Set([...persisted, ...known, ...explicit])];
    if (!destinations.includes(metadata.installation) || !destinations.includes(target)) {
      throw new Error('login: MOSETTA_TOKEN destination is not pinned; set MOSETTA_AUTH_ORIGINS explicitly for this custom installation');
    }
    return { token: envToken, from: 'MOSETTA_TOKEN', destinations };
  }
  const file = credentialPath(dir, metadata.installation);
  const ready = (record) => {
    requireReady(record);
    if (!record) return null;
    if (record.state !== 'ready' || typeof record.clientId !== 'string' || !record.clientId || record.clientId.length > 512
      || typeof record.refreshToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(record.refreshToken)
      || typeof record.accessToken !== 'string' || !Number.isSafeInteger(record.accessExpiresAt)
      || !Number.isSafeInteger(record.sessionExpiresAt) || record.accessExpiresAt > record.sessionExpiresAt
      || !Array.isArray(record.destinations) || record.destinations.some((one) => originOf(one) !== one)) throw new Error('login: invalid OAuth credential record');
    if (record.installation !== metadata.installation || record.issuer !== metadata.issuer || !record.destinations?.includes(target)) throw new Error('login: this credential is not bound to that installation/destination; start a new login');
    if (record.sessionExpiresAt <= now()) return null;
    return record;
  };
  const stored = readCredential(file);
  const record = stored?.state === 'uncertain' ? stored : ready(stored);
  if (!record) return null;
  if (record.state === 'ready' && record.accessExpiresAt > now() + 30_000 && accessPass(record.accessToken, metadata.issuer, { program: true, now: now() })) return { token: record.accessToken, from: file, expiresAt: record.accessExpiresAt, destinations: [...record.destinations] };
  return withCredentialLock(file, async () => {
    const selected = ready(readCredential(file));
    if (!selected) return null;
    if (selected.accessExpiresAt > now() + 30_000 && accessPass(selected.accessToken, metadata.issuer, { program: true, now: now() })) return { token: selected.accessToken, from: file, expiresAt: selected.accessExpiresAt, destinations: [...selected.destinations] };
    writeCredential(file, { ...selected, state: 'uncertain' });
    const reply = await json(fetchImpl, metadata.token_endpoint, form({ grant_type: 'refresh_token', client_id: selected.clientId, refresh_token: selected.refreshToken }));
    if (!reply.response.ok) throw new Error('login: refresh did not finish; run mosetta logout, then mosetta login');
    const rotated = { ...selected, ...tokens(reply.value, metadata.issuer, now(), selected.sessionExpiresAt), state: 'ready' };
    if (rotated.refreshToken === selected.refreshToken) throw new Error('login: Root did not rotate refresh; run mosetta logout, then mosetta login');
    writeCredential(file, rotated);
    return { token: rotated.accessToken, from: file, expiresAt: rotated.accessExpiresAt, destinations: [...rotated.destinations] };
  }, lockOptions);
}
