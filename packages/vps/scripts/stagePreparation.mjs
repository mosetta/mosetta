import { HranaSqlDatabase, SqlMigrationRunner } from '@mosetta/sqlite-http';
import { REGISTRY_MIGRATIONS } from '@mosetta/tenancy';
import { EMPTY_SHA256_HEX, S3SigV4Signer } from '@mosetta/s3-media/http';
import { legacyGaragePublicReader } from '../src/garagePublicReader.mjs';
import { restrictGaragePublicReader } from '../../../deploy/vps/garage-reader.mjs';

const BASELINE = '0001_init';
const operations = REGISTRY_MIGRATIONS.filter((step) => step.name !== BASELINE);
const readerName = 'mosetta-public-read';

export class PreparationError extends Error {}

async function receipts(db) {
  const { results } = await db.prepare('SELECT name FROM _mosetta_migrations').all();
  const names = new Set(results.map((row) => row.name));
  if (!names.has(BASELINE)) throw new PreparationError('The registry has no recorded installation baseline');
  return names;
}

export async function prepareExistingRegistry(db, write = false) {
  await receipts(db);
  if (write) await new SqlMigrationRunner().apply(db, operations);
  const applied = await receipts(db);
  if (operations.some((step) => !applied.has(step.name))) throw new PreparationError('The registry has outstanding migrations');
}

function bucketRoles(env) {
  const values = {
    code: env.S3_BUCKET_CODE || 'mosetta-code', cdn: env.S3_BUCKET_CDN || 'mosetta-cdn',
    projects: env.S3_BUCKET_PROJECTS || 'mosetta-projects', privateCode: env.S3_BUCKET_CODE_PRIVATE || 'mosetta-code-private',
  };
  if (new Set(Object.values(values)).size !== 4 || Object.values(values).some((b) => !/^[a-z0-9][a-z0-9.-]+$/.test(b))) {
    throw new PreparationError('Four distinct bucket roles are required');
  }
  return values;
}

async function readerOf(env) {
  const accessKeyId = env.S3_PUBLIC_READ_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.S3_PUBLIC_READ_SECRET_ACCESS_KEY?.trim();
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) throw new PreparationError('Incomplete public reader credentials');
  const secret = env.PLATFORM_INTERNAL_SECRET?.trim();
  const pair = accessKeyId ? { accessKeyId, secretAccessKey }
    : secret?.length >= 32 ? await legacyGaragePublicReader(secret) : null;
  if (!pair || !env.S3_ACCESS_KEY_ID || pair.accessKeyId === env.S3_ACCESS_KEY_ID) throw new PreparationError('A separate Garage reader is required');
  return pair;
}

function adminClient(env, request) {
  const endpoint = (env.GARAGE_ADMIN_URL || 'http://garage:3903').replace(/\/+$/, '');
  if (!env.GARAGE_ADMIN_TOKEN) throw new PreparationError('The primary requires its configured Garage admin token');
  return async (method, route, body) => {
    const response = await request(endpoint + route, {
      method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { authorization: 'Bearer ' + env.GARAGE_ADMIN_TOKEN, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { ok: response.ok, status: response.status, json: response.ok && text ? JSON.parse(text) : null };
  };
}

async function configureReader(admin, roles, reader) {
  const ids = new Map();
  for (const [role, alias] of Object.entries(roles)) {
    const info = await admin('GET', '/v2/GetBucketInfo?globalAlias=' + encodeURIComponent(alias));
    if (!info.ok || !info.json?.id) throw new PreparationError('An existing Garage bucket is unavailable');
    ids.set(role, info.json.id);
  }
  if (new Set(ids.values()).size !== ids.size) throw new PreparationError('Bucket aliases refer to the same physical bucket');
  const route = '/v2/GetKeyInfo?id=' + encodeURIComponent(reader.accessKeyId);
  let key = await admin('GET', route);
  if (key.status === 404) {
    const imported = await admin('POST', '/v2/ImportKey', { ...reader, name: readerName });
    if (!imported.ok && imported.status !== 409) throw new PreparationError('Unable to provision the Garage reader');
    key = await admin('GET', route);
  }
  if (!key.ok || key.json?.name !== readerName) throw new PreparationError('The configured reader is not the dedicated Garage key');
  await restrictGaragePublicReader(admin, reader.accessKeyId, new Set([ids.get('code'), ids.get('cdn')]));
}

async function checkBucketReads(config, reader, request) {
  for (const [role, name] of Object.entries(config.roles)) {
    const url = new URL(config.endpoint);
    url.pathname = url.pathname.replace(/\/+$/, '') + '/' + encodeURIComponent(name);
    const signed = await S3SigV4Signer.signRequest({
      url: url.href, method: 'HEAD', credentials: reader, region: config.region, payloadHash: EMPTY_SHA256_HEX,
    });
    const response = await request(url, { method: 'HEAD', headers: signed, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    await response.body?.cancel();
    const publicBucket = role === 'code' || role === 'cdn';
    if (publicBucket ? response.status !== 200 : response.status !== 403) throw new PreparationError('Unexpected reader access for ' + role);
  }
}

async function waitForReplica(db) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await prepareExistingRegistry(db);
      return;
    } catch (error) {
      // fallback: the local replica can lag the primary immediately after a migration.
      if (attempt === 19) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}

export async function prepareStageData(role, env, options = {}) {
  if (role !== 'primary' && role !== 'worker') throw new PreparationError('Choose primary or worker');
  const request = options.fetch ?? fetch;
  const primary = role === 'primary';
  const sqlUrl = env.SQLD_PRIMARY_URL || (primary ? env.SQLD_URL || 'http://sqld:8080' : 'http://sqld-primary:8088');
  const registry = options.database ?? ((url) => new HranaSqlDatabase({ url, authToken: env.SQLD_AUTH_TOKEN || undefined,
    fetchImpl: (input, init) => request(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(30_000) }) }));
  // The embedded worker exposes no cross-container SQL listener. The primary
  // checks migrations and the worker host probes its local and strict paths.
  const embeddedWorker = !primary && env.MOSETTA_STAGE_EMBEDDED_WORKER === '1';
  const db = embeddedWorker ? null : registry(sqlUrl);
  const reader = await readerOf(env);
  const roles = bucketRoles(env);
  if (db) await receipts(db);
  if (primary && env.MOSETTA_STORAGE_BACKEND !== 'filesystem') await configureReader(adminClient(env, request), roles, reader);
  const endpoint = new URL(env.S3_INTERNAL_ENDPOINT || 'http://garage:3900');
  if (!primary && endpoint.hostname === 'garage') endpoint.hostname = 'stage-garage-primary';
  await checkBucketReads({ roles, endpoint: endpoint.href, region: env.S3_REGION || 'auto' }, reader, request);
  if (embeddedWorker) return;
  await prepareExistingRegistry(db, primary);
  if (!primary) await waitForReplica(registry(env.SQLD_URL || 'http://sqld-replica:8080'));
}
