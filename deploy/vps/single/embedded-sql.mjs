import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createServer } from '../../../packages/sql/src/sql.mjs';

// The native listeners are local to the container. Only the authenticated
// maintenance API and the mutually authenticated peer API may forward to them.
const compatibility = { httpPort: 18080, adminPort: 18081 };
const loopback = '127.0.0.1';
const peerPort = 5002;
const validName = /^[a-z0-9][a-z0-9_-]{0,127}$/;

function route(method, path) {
  if ((method === 'POST' && path === '/v2/pipeline') || (method === 'GET' && path === '/dump')) return 'user';
  if ((method === 'POST' && /^\/v1\/namespaces\/[a-z0-9][a-z0-9_-]{0,127}\/create$/.test(path)) ||
      (method === 'DELETE' && /^\/v1\/namespaces\/[a-z0-9][a-z0-9_-]{0,127}$/.test(path))) return 'admin';
}

function authorized(req, expected) {
  const credential = Buffer.from(req.headers.authorization ?? '');
  return expected.length === credential.length && timingSafeEqual(expected, credential);
}

function proxy({ channel, token, remote }) {
  const expected = token && Buffer.from('Bearer ' + token);
  return (req, res) => {
    const destination = route(req.method, req.url);
    const fromHost = /^([a-z0-9][a-z0-9_-]{0,127})\.sqld(?::[0-9]+)?$/.exec(req.headers.host || '')?.[1];
    const name = req.headers['x-namespace'] ?? fromHost ?? 'default';
    if (expected && !authorized(req, expected)) return res.writeHead(401).end();
    if (!destination || (channel && channel !== destination) || !validName.test(name) || (fromHost && name !== fromHost)) {
      return res.writeHead(404).end();
    }
    const target = remote ?? { host: loopback, port: destination === 'user' ? compatibility.httpPort : compatibility.adminPort };
    // Never use an inbound Host, destination URL, credentials or hop-by-hop headers.
    const headers = { host: 'localhost', 'x-namespace': name, 'content-type': 'application/json' };
    const upstream = (remote ? https : http).request({
      ...target, method: req.method, path: req.url, headers, signal: AbortSignal.timeout(90_000),
    }, response => {
      res.writeHead(response.statusCode, { 'content-type': response.headers['content-type'] ?? 'application/octet-stream' });
      void pipeline(response, res).catch(() => res.destroy());
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
    void pipeline(req, upstream).catch(() => upstream.destroy());
  };
}

function credentials(root) {
  if (!isAbsolute(root || '')) throw new Error('Provide an absolute SQL TLS directory');
  return { ca: join(root, 'ca.pem'), cert: join(root, 'cert.pem'), key: join(root, 'key.pem') };
}

function maintenanceTokens(env) {
  const tokens = [env.SQLD_AUTH_TOKEN, env.SQLD_ADMIN_AUTH_TOKEN];
  const secrets = [...tokens, env.MOSETTA_CLUSTER_TOKEN, env.MOSETTA_BUILDER_TOKEN].filter(Boolean);
  if (tokens.some(value => !value || !/^[!-~]{32,512}$/.test(value)) || new Set(secrets).size !== secrets.length) {
    throw new Error('Provide distinct SQL maintenance credentials of at least 32 characters');
  }
  return tokens;
}

export async function startEmbeddedSql(env) {
  const path = env.MOSETTA_SQL_DIR;
  const primary = env.MOSETTA_CLUSTER_ROLE === 'primary';
  if (!primary && env.MOSETTA_CLUSTER_ROLE !== 'worker') throw new Error('Embedded SQL requires a cluster role');
  if (!isAbsolute(path || '') || path === '/' || !lstatSync(path).isDirectory()) throw new Error('Expected mounted SQL storage');
  const external = [env.SQLD_URL, env.SQLD_PRIMARY_URL, env.SQLD_NAMESPACE_URL].some(
    url => url && url !== 'http://localhost:18080',
  ) || (env.SQLD_ADMIN_URL && env.SQLD_ADMIN_URL !== 'http://localhost:18081');
  if (external || env.SQLD_SHARDS || env.SQLD_PRIMARY_GRPC_URL ||
      (env.SQLD_ENABLE_BOTTOMLESS_REPLICATION && !['false', '0'].includes(env.SQLD_ENABLE_BOTTOMLESS_REPLICATION))) {
    throw new Error('Embedded SQL cannot take over sharded, external or Bottomless storage');
  }
  if (primary && env.MOSETTA_SQL_BOOTSTRAP !== '1') {
    const file = lstatSync(join(path, 'dbs/default/data'), { throwIfNoEntry: false });
    if (!file?.isFile() || !file.size) throw new Error('Missing primary registry. Refusing to initialize an empty owner');
  }
  const tokens = primary && maintenanceTokens(env);
  const bundled = '/opt/mosetta/sqld.node';
  const binary = env.MOSETTA_SQL_BINARY ?? bundled;
  const sha256 = env.MOSETTA_SQL_SHA256 ?? (binary === bundled
    ? /^([a-f0-9]{64})  sqld\.node$/.exec(readFileSync(bundled + '.sha256', 'utf8').trim())?.[1] : undefined);
  if (!sha256) throw new Error('Missing trusted SQL digest');
  const tls = credentials(env.MOSETTA_SQL_TLS_DIR);
  const certificates = { ca: readFileSync(tls.ca), key: readFileSync(tls.key), cert: readFileSync(tls.cert),
    minVersion: 'TLSv1.2', rejectUnauthorized: true };
  const host = primary ? '0.0.0.0' : env.MOSETTA_SQL_PRIMARY;
  const sql = await createServer({
    path, binary, sha256, compatibility: primary ? compatibility : undefined,
    replication: { host, port: 5001, tls, role: primary ? 'primary' : 'replica' },
    maxActiveNamespaces: Number(env.SQLD_MAX_ACTIVE_NAMESPACES || (primary ? 512 : 128)),
  });
  const listeners = [];
  let agent;
  async function listen(server, port, address) {
    server.requestTimeout = 90_000;
    server.maxConnections = 256;
    listeners.push(server);
    server.listen(port, address);
    await once(server, 'listening');
  }
  async function close() {
    await Promise.all(listeners.map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })));
    agent?.destroy();
    await sql.close();
  }
  try {
    await sql.database('default', { consistency: 'primary' }).execute('SELECT 1');
    if (primary) {
      await listen(https.createServer({ ...certificates, requestCert: true }, proxy({})), peerPort, host);
      await listen(http.createServer(proxy({ channel: 'user', token: tokens[0] })), 8080, host);
      await listen(http.createServer(proxy({ channel: 'admin', token: tokens[1] })), 8081, host);
    } else {
      agent = new https.Agent({ ...certificates, keepAlive: true, servername: 'sqld', maxSockets: 64 });
      const remote = { host, port: peerPort, servername: 'sqld', agent };
      await listen(http.createServer(proxy({ channel: 'user', remote })), compatibility.httpPort, loopback);
      await listen(http.createServer(proxy({ channel: 'admin', remote })), compatibility.adminPort, loopback);
    }
    // A numeric Host would select the "127" namespace in upstream Hrana.
    const url = 'http://localhost:' + compatibility.httpPort;
    return {
      sql, close,
      env: { ...env, SQLD_URL: url, SQLD_PRIMARY_URL: url, SQLD_NAMESPACE_URL: url,
        SQLD_ADMIN_URL: 'http://localhost:' + compatibility.adminPort, SQLD_NAMESPACE_MODE: 'header',
        SQLD_AUTH_TOKEN: '', SQLD_ADMIN_AUTH_TOKEN: '' },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
