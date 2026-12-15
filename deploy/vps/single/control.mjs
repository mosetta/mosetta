import http from 'node:http';
import { readdir, stat, statfs } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { configuration, token } from './config.mjs';
import { LocalCredentials } from '../../../packages/auth-service/src/local/localCredentials.ts';
import { deriveLocalPassword } from '../../../packages/auth-service/src/local/nodeScrypt.ts';

const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Set up mosetta</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f6f7fa;color:#192637;font:16px/1.5 system-ui}
main{width:min(35rem,94vw);margin:4vh auto;padding:2rem;background:white;border-radius:20px}
h1{font-size:1.75rem;margin:.5rem 0}strong{color:#4059c4}label,summary{display:block;font-weight:550;margin-top:1rem}
input,button{display:block;margin:.35rem 0;width:100%;border:1px solid #bec6d2;padding:.65rem;border-radius:.5rem;font:inherit}
button{color:white;background:#344ec4;border:0;margin-top:2rem;cursor:pointer}summary{cursor:pointer;color:#344ec4}
</style><main><strong>mosetta</strong><h1>Set up your server</h1>
Use a trusted connection or SSH tunnel. The setup page closes once the first owner is registered.
<form method="post" action="/setup" autocomplete="off">
<label>Setup token from the container log<input name="token" type="password" required></label>
<label>Platform domain<input name="PLATFORM_DOMAIN" placeholder="example.com" required></label>
<label>Owner email<input name="email" type="email" required></label>
<label>Local password (12–256 characters)<input name="password" type="password" minlength="12" maxlength="256" autocomplete="new-password"></label>
<details><summary>Use an external OIDC provider instead</summary>
<label>Issuer<input type="url" name="OIDC_ISSUER"></label><label>Client ID<input name="OIDC_CLIENT_ID"></label>
<label>Client secret<input type="password" name="OIDC_CLIENT_SECRET"></label><label>Owner subject (sub)<input name="subject"></label></details>
<details><summary>External storage and database</summary>
<label>S3 endpoint<input name="S3_ENDPOINT" type="url"></label><label>Region<input name="S3_REGION"></label>
<label>Access key ID<input name="S3_ACCESS_KEY_ID"></label><label>Secret access key<input name="S3_SECRET_ACCESS_KEY" type="password"></label>
<label>Master key for recovery (save separately)<input type="password" name="MOSETTA_MASTER_KEY" minlength="32"></label>
<label>External sqld HTTP URL<input name="SQLD_URL" type="url"></label><label>SQL auth token<input name="SQLD_AUTH_TOKEN" type="password"></label></details>
<button>Set up mosetta</button></form></main></html>`;

async function body(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 16384) throw new Error('Request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

function matches(value, expected) {
  const buf = Buffer.from(value || '');
  return buf.length === expected.length && timingSafeEqual(buf, Buffer.from(expected));
}

export function wizard(input, setup) {
  const secret = token();
  let started = false;
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'");
    if (started) return res.writeHead(410).end();
    if (req.url === '/') return res.writeHead(302, { location: '/setup' }).end();
    if (req.url !== '/setup') return res.writeHead(404).end();
    if (req.method === 'GET') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
    if (req.method !== 'POST') return res.writeHead(405).end();
    try {
      const form = new URLSearchParams(await body(req));
      if (!matches(form.get('token'), secret)) return res.writeHead(403).end();
      const email = form.get('email');
      const password = form.get('password');
      const subject = form.get('subject');
      const env = { ...input };
      for (const k of ['PLATFORM_DOMAIN', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'S3_ENDPOINT',
        'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_REGION', 'MOSETTA_MASTER_KEY', 'SQLD_URL', 'SQLD_AUTH_TOKEN']) {
        if (form.get(k)) env[k] = form.get(k).trim();
      }
      configuration(env);
      LocalCredentials.validate(email, env.OIDC_ISSUER ? 'oidc-subject' : password);
      if (env.OIDC_ISSUER && !subject?.trim()) throw new Error('Missing OIDC subject');
      if (env.MOSETTA_MASTER_KEY && (!env.S3_ENDPOINT || env.MOSETTA_MASTER_KEY.length < 32)) throw new Error('Invalid recovery settings');
      if (started) return res.writeHead(410).end();
      started = true;
      res.writeHead(202, { 'Content-Type': 'text/plain' }).end('Starting mosetta. Follow the container log, then open https://platform.' + env.PLATFORM_DOMAIN);
      server.close(() => setup(env, { email, password, subject }));
    } catch {
      res.writeHead(400).end('Check the domain, owner credentials and service settings.');
    }
  });
  server.listen(80, '0.0.0.0', () => console.info('Open /setup over a trusted connection. Setup token: ' + secret));
}

async function bytes(dir) {
  let total = 0;
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const path = dir + '/' + item.name;
    if (item.isDirectory()) total += await bytes(path);
    else if (item.isFile()) total += (await stat(path)).size;
  }
  return total;
}

export function control({ secret, accounts, status, store, state, persist }) {
  let saving = false;
  return http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!matches(req.headers.authorization, 'Bearer ' + secret)) return res.writeHead(403).end();
    try {
      if (req.method === 'GET' && req.url === '/status') {
        const disk = await statfs('/data');
        const info = status();
        return res.end(JSON.stringify({ ...info, diskFreeBytes: disk.bavail * disk.bsize,
          sqldBytes: info.sqld ? await bytes('/data/sqld') : 0, cacheBytes: await store.cacheBytes() }));
      }
      if (req.method === 'GET' && req.url === '/config') return res.end(JSON.stringify(state.config));
      if (req.method !== 'POST') return res.writeHead(404).end();
      const data = JSON.parse(await body(req));
      if (req.url === '/derive') return res.end(await deriveLocalPassword(data.password, data.salt));
      if (req.url === '/reset-password') await accounts.resetPassword(data.email, data.password);
      else if (req.url === '/link-oidc') await accounts.linkOidc(data.email, data.issuer, data.subject);
      else if (req.url === '/config') {
        const allowed = ['FS_CACHE_MAX_MB', 'MOSETTA_TLS', 'EGRESS_URL', 'BUILDER_URL', 'TELEMETRY_INGEST_URL',
          'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'CDN_PUBLIC_ORIGIN', 'CODE_PUBLIC_ORIGIN'];
        if (!Object.entries(data).every(([k, v]) => allowed.includes(k) && typeof v === 'string')) return res.writeHead(400).end();
        if (saving) return res.writeHead(409).end();
        saving = true;
        try {
          const next = configuration(data, state);
          await persist(next);
          Object.assign(state, next);
        } finally {
          saving = false;
        }
        return res.end('Restart required');
      } else return res.writeHead(404).end();
      res.end('OK');
    } catch {
      res.writeHead(400).end('Operation failed');
    }
  });
}
