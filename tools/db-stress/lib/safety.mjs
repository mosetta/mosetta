import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '../../..');
export const WORKSPACE_ROOT = path.resolve(REPO_ROOT, '..');

const ALLOWED_NON_PROD_DOMAINS = Object.freeze({
  'stage-vps': Object.freeze({
    id: 'stage-vps',
    platformDomain: 'mosetta.link',
    projectsDomain: 'mosetta.link',
    scheme: 'https',
    isLiveStage: true,
  }),
  'stage-cf': Object.freeze({
    id: 'stage-cf',
    platformDomain: 'mosetta.dev',
    projectsDomain: 'mosetta.dev',
    scheme: 'https',
    isLiveStage: true,
  }),
  docker: Object.freeze({
    id: 'docker',
    platformDomain: '127.0.0.1',
    projectsDomain: '127.0.0.1',
    scheme: 'http',
    isLiveStage: false,
  }),
});

const FORBIDDEN_HOST_SUFFIXES = Object.freeze([
  'mosetta.org',
  'mosetta.app',
]);

const ALLOWED_HOST_SUFFIXES = Object.freeze([
  'mosetta.link',
  'mosetta.dev',
  'mosetta.localhost',
  'localhost',
]);

function normalizeHost(rawHost) {
  return String(rawHost ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '');
}

function isLoopbackHost(host) {
  return host === 'localhost'
    || host === '127.0.0.1'
    || host === '::1'
    || host === '[::1]';
}

function matchesSuffix(host, suffix) {
  return host === suffix || host.endsWith(`.${suffix}`);
}

/**
 * Fail-closed check for any hostname or URL before sending load/chaos traffic.
 * Explicitly blocks production (`mosetta.org`, `*.mosetta.app`) and any unknown host.
 */
export function assertNonProductionUrl(rawUrl, context = 'target') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error(`[SAFETY FAIL-CLOSED] Empty URL rejected (${context})`);
  }
  const trimmed = rawUrl.trim();
  const lowered = trimmed.toLowerCase();
  if (lowered.includes('mosetta.org') || lowered.includes('mosetta.app')) {
    throw new Error(`[SAFETY FAIL-CLOSED] Production domain is strictly forbidden (${context}): ${trimmed}`);
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`[SAFETY FAIL-CLOSED] Malformed URL rejected (${context}): ${trimmed}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`[SAFETY FAIL-CLOSED] Unsupported protocol "${parsed.protocol}" (${context})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`[SAFETY FAIL-CLOSED] URL credentials/userinfo are forbidden (${context})`);
  }

  const host = normalizeHost(parsed.hostname);
  for (const forbidden of FORBIDDEN_HOST_SUFFIXES) {
    if (matchesSuffix(host, forbidden)) {
      throw new Error(`[SAFETY FAIL-CLOSED] Production host "${host}" is strictly forbidden (${context})`);
    }
  }

  const allowed = isLoopbackHost(host) || ALLOWED_HOST_SUFFIXES.some((suffix) => matchesSuffix(host, suffix));
  if (!allowed) {
    throw new Error(
      `[SAFETY FAIL-CLOSED] Unrecognized host "${host}" rejected (${context}). `
      + 'Only stage-vps (*.mosetta.link), stage-cf (*.mosetta.dev), and local loopback targets are permitted.',
    );
  }

  return parsed.toString();
}

/**
 * Fail-closed target name validator. Rejects `prod`, `production`, raw prod domains, and unknown targets.
 */
export function assertNonProductionTarget(rawTarget) {
  const normalized = String(rawTarget ?? '').trim().toLowerCase();
  if (!normalized) {
    throw new Error('[SAFETY FAIL-CLOSED] Target must be specified (stage-vps | stage-cf | docker)');
  }
  if (
    normalized === 'prod'
    || normalized === 'production'
    || normalized.includes('mosetta.org')
    || normalized.includes('mosetta.app')
  ) {
    throw new Error(`[SAFETY FAIL-CLOSED] Production target "${rawTarget}" is strictly forbidden`);
  }
  const canonical = normalized === 'stage' ? 'stage-cf' : normalized;
  const config = ALLOWED_NON_PROD_DOMAINS[canonical];
  if (!config) {
    throw new Error(
      `[SAFETY FAIL-CLOSED] Unknown target "${rawTarget}". Allowed targets: stage-vps, stage-cf, docker`,
    );
  }
  return config;
}

/**
 * Builds validated non-production origins for a live stage target.
 */
export function resolveTargetConfig(rawTarget) {
  const base = assertNonProductionTarget(rawTarget);
  if (!base.isLiveStage) {
    return { ...base };
  }
  const originOf = (host) => {
    const origin = `${base.scheme}://${host}`;
    assertNonProductionUrl(origin, `resolveTargetConfig(${base.id})`);
    return origin;
  };
  return {
    ...base,
    frontOrigin: originOf(base.platformDomain),
    platformOrigin: originOf(`platform.${base.platformDomain}`),
    authOrigin: originOf(`auth.${base.platformDomain}`),
    apiOrigin: originOf(`api.${base.platformDomain}`),
    siteHost: (subdomain) => {
      const host = `${subdomain}.${base.projectsDomain}`;
      assertNonProductionUrl(`${base.scheme}://${host}`, 'siteHost');
      return host;
    },
    siteOrigin: (subdomain) => originOf(`${subdomain}.${base.projectsDomain}`),
  };
}

/**
 * Loads E2E_SIGN_IN_SECRET without ever printing or exposing it in error strings.
 */
export function loadE2eSecret({ env = process.env, secretFile } = {}) {
  const fromEnv = env.E2E_SIGN_IN_SECRET?.trim();
  if (fromEnv) return fromEnv;

  const candidates = [
    ...(secretFile ? [path.resolve(secretFile)] : []),
    path.join(WORKSPACE_ROOT, '.mosetta', 'e2e-sign-in.secret'),
    path.join(REPO_ROOT, '.mosetta', 'e2e-sign-in.secret'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const value = fs.readFileSync(candidate, 'utf8').trim();
      if (value) return value;
    }
  }
  throw new Error(
    'Missing E2E_SIGN_IN_SECRET: set env E2E_SIGN_IN_SECRET or provide .mosetta/e2e-sign-in.secret',
  );
}

/**
 * Redacts Bearer tokens, cookies, and explicit secret values before writing logs or reports.
 */
export function sanitizeText(input, secrets = []) {
  let out = String(input ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/(__Host-mosetta-session|mosetta-session)=[^;\s]+/gi, '$1=[REDACTED]');
  return out;
}
