import http from 'node:http';
import os from 'node:os';
import { readFileSync } from 'node:fs';

function cgroup(file) {
  try { return readFileSync('/sys/fs/cgroup/' + file, 'utf8').trim(); }
  catch { return ''; }
}

export function resources(read = cgroup, memory = os.totalmem(), cpus = os.availableParallelism()) {
  const bytes = Number(read('memory.max') || read('memory/memory.limit_in_bytes'));
  const [quota, period] = read('cpu.max').split(' ').map(Number);
  const cores = (quota || Number(read('cpu/cpu.cfs_quota_us'))) / (period || Number(read('cpu/cpu.cfs_period_us')));
  return {
    mb: Math.floor(Math.min(memory, bytes > 0 ? bytes : Infinity) / 1048576),
    cpu: Math.max(1, Math.floor(Math.min(cpus, cores > 0 ? cores : Infinity))),
  };
}

export function limits(env, { mb, cpu } = resources()) {
  const threads = Math.max(1, Math.floor(cpu / 2));
  const size = Math.max(4, Math.min(16, Math.floor(mb / 128)));
  const defaults = {
    SQLD_MAX_LOG_SIZE: 32, SQLD_CHECKPOINT_INTERVAL_S: 300,
    SQLD_SOFT_HEAP_LIMIT_MB: Math.floor(mb / 4), SQLD_HARD_HEAP_LIMIT_MB: Math.floor(mb * 0.30),
    SQLD_MAX_ACTIVE_NAMESPACES: Math.min(100, Math.max(16, Math.floor(mb / 64))),
    SQLD_MAX_CONCURRENT_CONNECTIONS: Math.min(128, threads * 64),
    SQLD_MAX_CONCURRENT_REQUESTS: Math.min(128, threads * 48),
    SQLD_MAX_RESPONSE_SIZE: size + 'MB', SQLD_MAX_TOTAL_RESPONSE_SIZE: (size * 4) + 'MB',
    TOKIO_WORKER_THREADS: threads,
  };
  return Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, env[key] || String(value)]));
}

export function databaseEnv(env, passive) {
  const base = {
    PATH: process.env.PATH, RUST_LOG: env.SQLD_LOG_LEVEL || 'warn',
    SQLD_DB_PATH: '/data/sqld', SQLD_HTTP_LISTEN_ADDR: '127.0.0.1:8080', SQLD_ADMIN_LISTEN_ADDR: '127.0.0.1:8081',
    ...limits(env),
  };
  if (env.SQLD_PRIMARY_GRPC_URL) return { ...base, SQLD_PRIMARY_GRPC_URL: env.SQLD_PRIMARY_GRPC_URL };
  if (env.SQLD_GRPC_LISTEN_ADDR) base.SQLD_GRPC_LISTEN_ADDR = env.SQLD_GRPC_LISTEN_ADDR;
  if (!passive) return base;
  return {
    ...base,
    SQLD_ENABLE_BOTTOMLESS_REPLICATION: 'true',
    LIBSQL_BOTTOMLESS_DATABASE_ID: 'mosetta',
    LIBSQL_BOTTOMLESS_BUCKET: env.S3_BUCKET_STATE,
    LIBSQL_BOTTOMLESS_ENDPOINT: env.S3_ENDPOINT,
    LIBSQL_BOTTOMLESS_AWS_DEFAULT_REGION: env.S3_REGION,
    LIBSQL_BOTTOMLESS_AWS_ACCESS_KEY_ID: env.S3_ACCESS_KEY_ID,
    LIBSQL_BOTTOMLESS_AWS_SECRET_ACCESS_KEY: env.S3_SECRET_ACCESS_KEY,
    LIBSQL_BOTTOMLESS_BATCH_INTERVAL_SECS: '1',
    SQLD_BACKUP_META_STORE: 'true', SQLD_META_STORE_BACKUP_ID: 'mosetta-meta',
    SQLD_META_STORE_BUCKET_NAME: env.S3_BUCKET_STATE, SQLD_META_STORE_BUCKET_ENDPOINT: env.S3_ENDPOINT,
    SQLD_META_STORE_ACCESS_KEY_ID: env.S3_ACCESS_KEY_ID, SQLD_META_STORE_SECRET_ACCESS: env.S3_SECRET_ACCESS_KEY,
    SQLD_META_STORE_REGION: env.S3_REGION, SQLD_META_STORE_BACKUP_INTERVAL_S: '1',
  };
}

// A numeric Host would select namespace "127". Keep the default and named channels explicit.
export function namespaceRouter(env) {
  // One shared connection pool across namespaces. Reserve headroom for admin and WAL work.
  const ceiling = Math.min(Number(env.SQLD_MAX_CONCURRENT_CONNECTIONS), Number(env.SQLD_MAX_CONCURRENT_REQUESTS));
  const maxSockets = Math.max(1, Math.floor(ceiling * 0.75));
  const agent = new http.Agent({ keepAlive: true, maxSockets, maxFreeSockets: Math.min(8, maxSockets) });
  let active = 0;
  return http.createServer((request, response) => {
    const match = /^\/ns\/([a-zA-Z0-9_-]+)(\/.*)$/.exec(request.url);
    const path = match ? match[2] : request.url;
    if (!/^\/v[23]\/pipeline$/.test(path) || request.method !== 'POST') return response.writeHead(404).end();
    if (active >= maxSockets * 8) return response.writeHead(429).end();
    active++;
    response.once('close', () => { active--; });
    const upstream = http.request({
      agent,
      hostname: '127.0.0.1', port: 8080, method: 'POST', path,
      headers: { ...request.headers, host: match ? match[1] + '.sqld' : 'localhost' },
    }, (result) => {
      response.writeHead(result.statusCode, result.headers);
      result.pipe(response);
    });
    upstream.on('error', () => response.headersSent ? response.destroy() : response.writeHead(503).end());
    request.pipe(upstream);
  });
}
