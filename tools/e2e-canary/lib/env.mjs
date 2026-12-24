import { poolEnabled } from './stagePool.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CANARY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadStorageState(target, role, raw) {
  const b64Key = `E2E_${role.toUpperCase()}_STORAGE_B64`;
  const b64 = raw[b64Key]?.trim();
  if (b64) {
    try {
      return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    } catch {
      throw new Error(`Invalid base64 JSON in ${b64Key}`);
    }
  }
  const localPath = path.join(CANARY_ROOT, '.auth', `${target}-${role}.json`);
  if (fs.existsSync(localPath)) {
    return JSON.parse(fs.readFileSync(localPath, 'utf8'));
  }
  return null;
}

/**
 * Resolve target installation origins and required credentials from environment variables.
 * Supports either saved 30-day Mosetta storageState (E2E_*_STORAGE_B64 or .auth/<target>-<role>.json)
 * or direct Email+Password WorkOS sign-in. Never prints or logs secret values.
 */
export function loadCanaryEnv(raw = process.env) {
  const rawTarget = (raw.E2E_TARGET ?? 'prod').trim().toLowerCase();
  const target = rawTarget === 'stage-cf' ? 'stage' : rawTarget;
  if (target !== 'prod' && target !== 'stage' && target !== 'stage-vps' && target !== 'local') {
    throw new Error(`Unsupported E2E_TARGET="${rawTarget}" (expected "prod", "stage", "stage-cf", "stage-vps", or "local")`);
  }

  const scheme = target === 'local'
    ? (raw.LOCAL_ORIGIN_SCHEME?.trim().toLowerCase() || 'https')
    : 'https';
  const localBase = (raw.E2E_LOCAL_BASE?.trim() || 'mosetta.localhost').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const localPort = target === 'local' && raw.LOCAL_HTTPS_PORT?.trim() && raw.LOCAL_HTTPS_PORT.trim() !== '443'
    ? `:${raw.LOCAL_HTTPS_PORT.trim()}`
    : '';

  const domains = target === 'prod'
    ? { platform: 'mosetta.org', projects: 'mosetta.app' }
    : target === 'stage'
      ? { platform: 'mosetta.dev', projects: 'mosetta.dev' }
      : target === 'stage-vps'
        ? { platform: 'mosetta.link', projects: 'mosetta.link' }
        : { platform: localBase, projects: localBase };

  const originOf = (host) => `${scheme}://${host}${localPort}`;

  const e2eSignInSecret = target !== 'prod' ? (raw.E2E_SIGN_IN_SECRET?.trim() ?? '') : '';
  const pooled = poolEnabled(raw.MOSETTA_E2E_POOL);
  const lease = raw.MOSETTA_E2E_LEASE;
  if (pooled && (!['stage-cf', 'stage-vps'].includes(rawTarget) || !e2eSignInSecret || !lease)) {
    throw new Error('Missing stage account lease or invalid target. Run scripts/stageSuites.mjs to acquire an account pair.');
  }
  if (!pooled && lease) throw new Error('Unexpected account lease outside a pooled suite');

  function account(role) {
    // No saved session or interactive login may override an assigned identity.
    if (pooled) return { role, storageState: null, hasE2eSignIn: true };
    const prefix = `E2E_${role.toUpperCase()}`;
    const email = raw[prefix + '_EMAIL']?.trim() || (e2eSignInSecret ? `test${role}@mosetta.dev` : '');
    return {
      role, email, password: raw[prefix + '_PASSWORD'] ?? '',
      storageState: loadStorageState(target, role, raw),
      hasE2eSignIn: Boolean(e2eSignInSecret && email),
    };
  }

  return {
    target,
    platformOrigin: originOf(`platform.${domains.platform}`),
    frontOrigin: originOf(domains.platform),
    authOrigin: originOf(`auth.${domains.platform}`),
    apiOrigin: originOf(`api.${domains.platform}`),
    codeOrigin: originOf(`code.${domains.platform}`),
    idpOrigin: target === 'local' ? originOf(`idp.${domains.platform}`) : null,
    projectsDomain: domains.projects,
    siteOrigin: (subdomain) => originOf(`${subdomain}.${domains.projects}`),
    siteHost: (subdomain) => `${subdomain}.${domains.projects}`,
    e2eSignInSecret,
    pooled,
    owner: account('owner'),
    editor: account('editor'),
    signInBody: ({ role, email }) => pooled ? { lease, role } : { email },
  };
}

export function requireAccount(account, roleName) {
  const hasState = Boolean(account.storageState);
  const hasPassword = Boolean(account.email && account.password);
  const hasE2eSignIn = Boolean(account.hasE2eSignIn);
  if (!hasState && !hasPassword && !hasE2eSignIn) {
    throw new Error(
      `Missing ${roleName} credentials: set E2E_SIGN_IN_SECRET (stage only), run "pnpm run auth:capture" (or set E2E_${roleName.toUpperCase()}_STORAGE_B64), `
      + `or set E2E_${roleName.toUpperCase()}_EMAIL and E2E_${roleName.toUpperCase()}_PASSWORD`,
    );
  }
  return account;
}

/** Generate a valid, unique subdomain for this canary run (retired subdomains are retained). */
export function uniqueSubdomain(prefix = 'e2e') {
  const now = new Date();
  const stamp = [
    String(now.getUTCFullYear()).slice(2),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
  ].join('');
  const rand = crypto.randomBytes(3).toString('hex');
  return `${prefix}-${stamp}-${rand}`.toLowerCase();
}

/** Valid 1x1 blue PNG (68 bytes) for deterministic media & site-icon upload checks. */
export const SYNTHETIC_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==',
  'base64',
);
