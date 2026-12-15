import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const fields = [
  'PLATFORM_DOMAIN', 'PROJECTS_DOMAIN', 'MOSETTA_TLS', 'PUBLIC_SCHEME', 'OIDC_ISSUER', 'OIDC_CLIENT_ID',
  'S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET_STATE', 'S3_BUCKET_PROJECTS', 'S3_BUCKET_CODE', 'S3_BUCKET_CODE_PRIVATE',
  'S3_BUCKET_CDN', 'FS_CACHE_MAX_MB', 'SQLD_URL', 'SQLD_ADMIN_URL', 'SQLD_NAMESPACE_URL',
  'CODE_PUBLIC_ORIGIN', 'CDN_PUBLIC_ORIGIN', 'EGRESS_URL', 'BUILDER_URL', 'TELEMETRY_INGEST_URL',
];
const secretFields = [
  'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'SQLD_AUTH_TOKEN', 'SQLD_ADMIN_AUTH_TOKEN', 'OIDC_CLIENT_SECRET',
  'IDENTITY_SIGNING_KEYS', 'IDENTITY_ACTIVE_KID', 'PLATFORM_INTERNAL_SECRET', 'IDENTITY_INTERNAL_SECRET',
  'COOKIE_SIGNING_KEY', 'SECRETS_KEY', 'PREVIEW_SIGNING_KEY', 'TELEMETRY_INGEST_SECRET',
];

export const token = () => randomBytes(32).toString('hex');

function generateSecrets() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const kid = 'vps-k1';
  const jwk = { ...privateKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'ES256' };
  return {
    IDENTITY_ACTIVE_KID: kid, IDENTITY_SIGNING_KEYS: JSON.stringify({ keys: [jwk] }),
    PLATFORM_INTERNAL_SECRET: token(), IDENTITY_INTERNAL_SECRET: token(), COOKIE_SIGNING_KEY: token(),
    SECRETS_KEY: randomBytes(32).toString('base64'), PREVIEW_SIGNING_KEY: token(),
    FS_ACCESS_KEY_ID: token(), FS_SECRET_ACCESS_KEY: token(),
    FS_READER_ID: token(), FS_READER_SECRET: token(),
  };
}

export function readJson(name) {
  try { return JSON.parse(readFileSync('/data/' + name + '.json', 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function writeJson(name, value) {
  mkdirSync('/data', { recursive: true, mode: 0o700 });
  const path = '/data/' + name + '.json';
  writeFileSync(path + '.new', JSON.stringify(value) + '\n', { mode: 0o600 });
  renameSync(path + '.new', path);
}

function select(env, keys) {
  return Object.fromEntries(keys.filter(k => env[k]).map(k => [k, env[k]]));
}

export function configuration(input, state) {
  const env = { ...state?.config, ...state?.secrets, ...input };
  const secrets = { ...(state?.secrets ?? generateSecrets()), ...select(env, secretFields) };
  const config = {
    S3_BUCKET_PROJECTS: 'mosetta-projects', S3_BUCKET_CODE: 'mosetta-code',
    S3_BUCKET_CODE_PRIVATE: 'mosetta-code-private', S3_BUCKET_CDN: 'mosetta-cdn',
    S3_BUCKET_STATE: 'mosetta-state', S3_REGION: 'us-east-1', FS_CACHE_MAX_MB: '512',
    ...select(env, fields),
  };
  config.PROJECTS_DOMAIN ||= config.PLATFORM_DOMAIN;
  for (const host of [config.PLATFORM_DOMAIN, config.PROJECTS_DOMAIN]) {
    if (!host || host.length > 253 || host.split('.').some(s => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))) {
      throw new Error('Invalid platform or project domain');
    }
  }
  const buckets = Object.entries(config).filter(([k]) => k.startsWith('S3_BUCKET_')).map(([, v]) => v);
  if (new Set(buckets).size !== buckets.length || buckets.some(b => !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(b))) {
    throw new Error('Use distinct S3 bucket names');
  }
  if (config.S3_ENDPOINT && (!secrets.S3_ACCESS_KEY_ID || !secrets.S3_SECRET_ACCESS_KEY)) throw new Error('Missing S3 credentials');
  if (config.OIDC_ISSUER && (!config.OIDC_CLIENT_ID || !secrets.OIDC_CLIENT_SECRET)) throw new Error('Incomplete OIDC configuration');
  if (env.SQLD_URL && env.SQLD_PRIMARY_GRPC_URL) throw new Error('Select one database mode');
  if (!/^\d+$/.test(config.FS_CACHE_MAX_MB)) throw new Error('Invalid cache limit');
  for (const k of ['SQLD_URL', 'SQLD_ADMIN_URL', 'S3_ENDPOINT', 'EGRESS_URL', 'OIDC_ISSUER']) {
    if (!config[k]) continue;
    const url = new URL(config[k]);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid ' + k);
  }
  return { config: select(config, fields), secrets };
}

export function storageConfig(env) {
  if (!env.S3_ENDPOINT) return undefined;
  return {
    internalEndpoint: env.S3_ENDPOINT, region: env.S3_REGION || 'us-east-1',
    credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
    fetch: (url, init) => fetch(url, { ...init, redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(60000), ...(init?.signal ? [init.signal] : [])]) }),
  };
}

export function runtimeEnv(env, secrets, supervisorToken) {
  const domain = env.PLATFORM_DOMAIN;
  const scheme = env.PUBLIC_SCHEME || 'https';
  const egress = new URL(env.EGRESS_URL || 'http://127.0.0.1:9001');
  if (egress.protocol !== 'http:' || egress.pathname !== '/') throw new Error('EGRESS_URL must be an HTTP origin');
  const runtime = {
    ...env, PORT: '9000', PUBLIC_SCHEME: scheme, VPS_SUPERVISOR_TOKEN: supervisorToken,
    EGRESS_HOST: egress.hostname, EGRESS_PORT: egress.port || '80',
    OPERATOR_PERMISSION: env.OPERATOR_PERMISSION || '@mosetta/platform.operate',
    IDENTITY_AUDIENCE: env.IDENTITY_AUDIENCE || 'mosetta:vps',
    S3_INTERNAL_ENDPOINT: 'http://127.0.0.1:9003', S3_MUTABLE_OBJECTS_SQL: '1',
    S3_ACCESS_KEY_ID: secrets.FS_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY: secrets.FS_SECRET_ACCESS_KEY,
    S3_PUBLIC_READ_ACCESS_KEY_ID: secrets.FS_READER_ID, S3_PUBLIC_READ_SECRET_ACCESS_KEY: secrets.FS_READER_SECRET,
    S3_REGION: 'auto', S3_PUBLIC_ENDPOINT: scheme + '://s3.' + domain,
    CODE_PUBLIC_ORIGIN: env.CODE_PUBLIC_ORIGIN || scheme + '://code.' + domain,
    CDN_PUBLIC_ORIGIN: env.CDN_PUBLIC_ORIGIN || scheme + '://cdn.' + domain,
  };
  if (!env.SQLD_URL) Object.assign(runtime, {
    SQLD_URL: 'http://127.0.0.1:8082', SQLD_NAMESPACE_URL: 'http://127.0.0.1:8082', SQLD_NAMESPACE_MODE: 'path',
    SQLD_ADMIN_URL: env.SQLD_ADMIN_URL || 'http://127.0.0.1:8081',
  });
  for (const k of ['MOSETTA_MASTER_KEY', 'S3_ENDPOINT', 'S3_BUCKET_STATE', 'RUST_LOG']) delete runtime[k];
  return runtime;
}
