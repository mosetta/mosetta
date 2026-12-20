#!/usr/bin/env node
/**
 * Unified Adapter Contract Parity Suite.
 *
 * Runs the exact same 18 end-to-end contract scenarios against every adapter with
 * ZERO provider-specific skips (`if (isVps) skip` is forbidden — failures are reported honestly):
 *
 *   --adapter dev-runtime   Starts a loopback host with Node or MOSETTA_DEV_RUNTIME=workerd
 *   --adapter single-vps    Local Docker HTTP on 127.0.0.1:$E2E_VPS_HTTP_PORT with E2E_SIGN_IN_SECRET
 *   --adapter stage-vps     Runs against https://mosetta.link via POST /e2e/sign-in
 *   --adapter stage-cf      Runs against https://mosetta.dev via POST /e2e/sign-in
 *   --out <path>            Writes structured parity JSON report for Quality Dashboard
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadCanaryEnv, SYNTHETIC_PNG, uniqueSubdomain } from '../lib/env.mjs';
import { createMcpClient } from '../lib/mcp.mjs';
import { singleVpsFetch } from '../lib/singleVpsFetch.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');

export const PARITY_SCENARIOS = [
  { id: 'public_front_and_jwks', category: 'Core HTTP', title: 'Public front, robots, sitemap, 404 & JWKS' },
  { id: 'auth_e2e_sign_in_and_sso', category: 'Auth & Identity', title: 'E2E sign-in & Cabinet SSO bounce' },
  { id: 'site_provision_and_blocks', category: 'Provisioning', title: 'Provision site, verify live & catalog blocks' },
  { id: 'palette_push_sources_check', category: 'Push & Build', title: 'Palette sources write & preflight/check' },
  { id: 'page_create_edit_publish_ssr', category: 'Publish & SSR', title: 'Create page, edit draft, publish & SSR HTML' },
  { id: 'prefab_create_and_publish', category: 'Publish & SSR', title: 'Create & publish reusable prefab' },
  { id: 'concurrent_edit_cas_conflict', category: 'Concurrent Edit', title: 'Stale draft seq fails with CAS conflict' },
  { id: 'preview_share_and_isolation', category: 'Preview', title: 'Share preview link renders draft anonymously' },
  { id: 'media_private_upload_and_auth', category: 'Media (Private)', title: 'Private media upload, SHA-256 complete & 401/403 anon guard' },
  { id: 'media_publish_and_sync_list', category: 'Media (Public)', title: 'Publish media to CDN & SHA-256 dedup list sync' },
  { id: 'secrets_seal_and_mask', category: 'Secrets', title: 'Sealed secrets masked while plain settings readable' },
  { id: 'server_action_auth_and_schema', category: 'ServerAction', title: 'ServerAction auth guard, validation & execution' },
  { id: 'rbac_owner_vs_editor_vs_anon', category: 'RBAC', title: 'Owner vs non-member editor (403) vs anonymous (401)' },
  { id: 'upgrade_plan_and_rollback', category: 'Upgrade & Rollback', title: 'PM-0003 upgrade plan, batches & rollback contract' },
  { id: 'telemetry_trace_id_and_query', category: 'Telemetry', title: 'SSR trace ID, signed browser beacon and optional palette trace lookup' },
  { id: 'operator_gc_dry_run', category: 'GC (PM-0035)', title: 'Operator GC fail-closed auth & dry-run plan' },
  { id: 'cross_palette_extensions_contract', category: 'Extensions (PM-0070)', title: 'Data Extension Point broker & palette extensions toggle contract' },
  { id: 'token_revocation_and_cleanup', category: 'Cleanup', title: 'Program token revocation (401) & site retirement (404)' },
];

class CookieJar {
  constructor() {
    this.store = new Map();
  }

  ingestResponse(urlString, response) {
    const url = new URL(urlString);
    const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const parts = raw.split(';').map((p) => p.trim()).filter(Boolean);
      if (!parts.length) continue;
      const eq = parts[0].indexOf('=');
      if (eq <= 0) continue;
      const name = parts[0].slice(0, eq).trim();
      const value = parts[0].slice(eq + 1).trim();
      let domain = url.hostname.toLowerCase();
      let hostOnly = true;
      let cookiePath = '/';
      let secure = false;
      let expiresMs = null;
      for (let i = 1; i < parts.length; i++) {
        const attr = parts[i];
        const aEq = attr.indexOf('=');
        const k = (aEq >= 0 ? attr.slice(0, aEq) : attr).trim().toLowerCase();
        const v = aEq >= 0 ? attr.slice(aEq + 1).trim() : '';
        if (k === 'domain' && v) { domain = v.replace(/^\./, '').toLowerCase(); hostOnly = false; }
        else if (k === 'path' && v) cookiePath = v;
        else if (k === 'secure') secure = true;
        else if (k === 'max-age') {
          const secs = Number(v);
          if (Number.isFinite(secs)) expiresMs = secs <= 0 ? 0 : Date.now() + secs * 1000;
        }
      }
      const key = `${domain}|${cookiePath}|${name}`;
      if (expiresMs !== null && expiresMs <= Date.now()) this.store.delete(key);
      else this.store.set(key, { name, value, domain, hostOnly, path: cookiePath, secure, expiresMs });
    }
  }

  headerFor(urlString) {
    const url = new URL(urlString);
    const host = url.hostname.toLowerCase();
    const pathname = url.pathname || '/';
    const isHttps = url.protocol === 'https:';
    const now = Date.now();
    const matched = [];
    for (const [key, c] of this.store.entries()) {
      if (c.expiresMs !== null && c.expiresMs <= now) { this.store.delete(key); continue; }
      if (c.secure && !isHttps) continue;
      const domainMatch = c.hostOnly ? host === c.domain : host === c.domain || host.endsWith(`.${c.domain}`);
      if (!domainMatch) continue;
      const pathMatch = pathname === c.path || pathname.startsWith(c.path.endsWith('/') ? c.path : `${c.path}/`) || c.path === '/';
      if (!pathMatch) continue;
      matched.push(`${c.name}=${c.value}`);
    }
    return matched.join('; ');
  }
}

function decodeHtmlEntities(str) {
  return str
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', '\'')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

async function fetchWithCookies(fetchImpl, url, { jar, method = 'GET', headers = {}, body, redirect = 'manual', timeoutMs = 30_000, sameOrigin = true } = {}) {
  const reqHeaders = new Headers(headers);
  if (jar) {
    const cookie = jar.headerFor(url);
    if (cookie) reqHeaders.set('cookie', cookie);
    if (!reqHeaders.has('sec-fetch-site') && sameOrigin !== false) {
      reqHeaders.set('sec-fetch-site', 'same-origin');
    }
  }
  const res = await fetchImpl(url, {
    method,
    headers: reqHeaders,
    body,
    redirect,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (jar) jar.ingestResponse(url, res);
  const buf = Buffer.from(await res.arrayBuffer());
  return { res, status: res.status, buf, text: buf.toString('utf8') };
}

function parseJson(text, label) {
  try { return JSON.parse(text); } catch {
    throw new Error(`${label}: expected JSON, got: ${text.slice(0, 240)}`);
  }
}

async function establishSession(httpFetch, jar, origin, authOrigin, { requireEditor = false } = {}) {
  let currentUrl = `${origin}/__mosetta__/identity/start?return=%2F`;
  for (let hop = 0; hop < 12; hop++) {
    const step = await httpFetch(currentUrl, { jar, redirect: 'manual' });
    if (step.status < 300 || step.status >= 400) break;
    const loc = step.res.headers.get('location');
    if (!loc) break;
    const next = new URL(loc, currentUrl);
    if (next.origin !== new URL(origin).origin && next.origin !== new URL(authOrigin).origin) {
      throw new Error(`Unexpected SSO redirect to external origin ${next.origin}`);
    }
    currentUrl = next.toString();
    if (currentUrl === `${origin}/` || currentUrl.startsWith(`${origin}/?`)) break;
  }
  if (!requireEditor) {
    const cookie = jar.headerFor(origin);
    if (!cookie.includes('mosetta-session=')) {
      throw new Error(`Host session cookie not set on ${origin}`);
    }
    return null;
  }
  const proj = await httpFetch(`${origin}/__mosetta__/project`, { jar });
  if (proj.status !== 200) throw new Error(`GET /__mosetta__/project returned ${proj.status}`);
  const data = parseJson(proj.text, 'project');
  if (!data?.signedIn?.id) throw new Error('Session not signed in after SSO');
  return data;
}

async function mintProgramToken(httpFetch, jar, authOrigin, { subdomain, label }) {
  const start = await httpFetch(`${authOrigin}/account/program/start`, {
    jar,
    method: 'POST',
    headers: { origin: authOrigin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ label }).toString(),
  });
  if (start.status !== 302 && start.status !== 303) {
    throw new Error(`POST /account/program/start returned ${start.status}`);
  }
  let nextUrl = new URL(start.res.headers.get('location') ?? '', authOrigin).toString();
  let html = '';
  for (let i = 0; i < 6; i++) {
    const step = await httpFetch(nextUrl, { jar });
    if (step.status === 200) { html = step.text; break; }
    if (step.status >= 300 && step.status < 400) {
      nextUrl = new URL(step.res.headers.get('location') ?? '', nextUrl).toString();
    } else {
      throw new Error(`GET /authorize returned ${step.status}`);
    }
  }
  const nonceM = /name="request"\s+value="([^"]+)"/.exec(html);
  if (!nonceM) throw new Error('Missing request nonce on consent page');
  const nonce = decodeHtmlEntities(nonceM[1]);

  const blocks = html.match(/<details\b[^>]*data-consent-project[^>]*>[\s\S]*?<\/details>/gi) ?? [];
  let ownerField = null;
  for (const block of blocks) {
    const nameM = /data-consent-project-name[^>]*>([^<]+)</i.exec(block);
    const pName = nameM ? decodeHtmlEntities(nameM[1]).trim().toLowerCase() : '';
    if (pName !== subdomain.toLowerCase() && !pName.includes(subdomain.toLowerCase())) continue;
    const rows = block.match(/data-test-id="identity-consent-template-row"[\s\S]*?(?=data-test-id="identity-consent-template-row"|<\/details>)/gi) ?? [];
    for (const row of rows) {
      const lblM = /data-consent-label[^>]*>\s*([^<]+?)\s*</i.exec(row);
      if (lblM && decodeHtmlEntities(lblM[1]).trim().toLowerCase() === 'owner') {
        const inpM = /name="(template\.\d+)"/i.exec(row);
        if (inpM) { ownerField = inpM[1]; break; }
      }
    }
    if (ownerField) break;
  }
  if (!ownerField) throw new Error(`Could not find Owner checkbox for ${subdomain}`);

  const approve = await httpFetch(`${authOrigin}/authorize`, {
    jar,
    method: 'POST',
    headers: { origin: authOrigin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ request: nonce, decision: 'approve', [ownerField]: 'yes' }).toString(),
  });
  if (approve.status !== 302 && approve.status !== 303) throw new Error(`POST /authorize returned ${approve.status}`);
  const cbUrl = new URL(approve.res.headers.get('location') ?? '', authOrigin).toString();
  const cb = await httpFetch(cbUrl, { jar });
  if (cb.status !== 200) throw new Error(`Program callback returned ${cb.status}`);
  const preM = /<pre[^>]*data-test-id="identity-account-new-key"[^>]*>([\s\S]*?)<\/pre>/i.exec(cb.text);
  if (!preM) throw new Error('Missing identity-account-new-key JSON');
  const parsed = parseJson(decodeHtmlEntities(preM[1]), 'program-key');
  if (!parsed?.access_token) throw new Error('Key bundle missing access_token');
  return parsed.access_token;
}

async function revokeProgramToken(httpFetch, jar, authOrigin, label) {
  const acct = await httpFetch(`${authOrigin}/account`, { jar });
  if (acct.status !== 200) return false;
  const cards = acct.text.match(/<article\b[^>]*data-test-id="identity-account-family"[^>]*>[\s\S]*?<\/article>/gi) ?? [];
  let familyId = null;
  for (const card of cards) {
    if (!card.includes('data-kind="program"')) continue;
    if (!card.includes(label)) continue;
    const idM = /action="[^"]*\/account\/revoke"[\s\S]*?name="id"\s+value="([^"]+)"/i.exec(card);
    if (idM) { familyId = decodeHtmlEntities(idM[1]); break; }
  }
  if (!familyId) {
    const forms = acct.text.match(/<form[^>]*action="[^"]*\/account\/revoke"[\s\S]*?<\/form>/gi) ?? [];
    for (const form of forms) {
      if (!form.includes(label)) continue;
      const idM = /name="id"\s+value="([^"]+)"/.exec(form);
      if (idM) { familyId = decodeHtmlEntities(idM[1]); break; }
    }
  }
  if (!familyId) return false;
  const res = await httpFetch(`${authOrigin}/account/revoke`, {
    jar,
    method: 'POST',
    headers: { origin: authOrigin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id: familyId }).toString(),
  });
  return res.status >= 200 && res.status < 400;
}

async function startDevRuntimeHost() {
  const hostScript = path.join(HERE, 'devRuntimeParityHost.ts');
  const cliRequire = createRequire(path.join(REPO_ROOT, 'packages/cli/package.json'));
  const esbuild = cliRequire('esbuild');
  // Resolve the host outside the temporary bundle so workerd can find its module graph.
  const nativeHost = process.env.MOSETTA_DEV_RUNTIME === 'workerd'
    ? pathToFileURL(cliRequire.resolve('@mosetta/node-host')).href : '';
  const bundledPath = path.join(os.tmpdir(), `mosetta-parity-host-${process.pid}-${Date.now()}.mjs`);
  await esbuild.build({
    entryPoints: [hostScript],
    outfile: bundledPath,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['node:*'],
    banner: {
      js: "import { createRequire as __mosettaCreateRequire } from 'node:module'; const require = __mosettaCreateRequire(import.meta.url);",
    },
  });
  const child = spawn(process.execPath, [bundledPath], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, MOSETTA_PARITY_NODE_HOST_URL: nativeHost },
  });
  const cleanupBundle = () => { try { fs.unlinkSync(bundledPath); } catch { /* ignore */ } };
  let stderrBuf = '';
  child.stderr.on('data', (chunk) => { stderrBuf += chunk.toString('utf8'); });

  const info = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      cleanupBundle();
      reject(new Error(`devRuntimeParityHost failed to start within 15s: ${stderrBuf}`));
    }, 15_000);
    const rl = readline.createInterface({ input: child.stdout });
    let settled = false;
    rl.on('line', (line) => {
      if (settled) return;
      const prefix = 'PARITY_HOST_READY:';
      const idx = line.indexOf(prefix);
      if (idx === -1) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      try {
        resolve(JSON.parse(line.slice(idx + prefix.length)));
      } catch (err) {
        cleanupBundle();
        reject(new Error(`Bad host startup line "${line}": ${err} (stderr: ${stderrBuf})`));
      }
    });
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      cleanupBundle();
      reject(new Error(`devRuntimeParityHost exited early (${code}): ${stderrBuf}`));
    });
  });

  return {
    origin: info.origin,
    e2eSecret: info.e2eSecret,
    operatorToken: info.operatorToken,
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
      cleanupBundle();
    },
  };
}

function parseCliArgs(argv) {
  let adapter = process.env.E2E_ADAPTER || process.env.E2E_TARGET || 'dev-runtime';
  let outPath = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--adapter' || argv[i] === '--target') adapter = argv[++i];
    else if (argv[i] === '--out') outPath = argv[++i];
  }
  if (adapter === 'stage') adapter = 'stage-cf';
  if (!['dev-runtime', 'single-vps', 'stage-vps', 'stage-cf'].includes(adapter)) {
    throw new Error(`Invalid --adapter "${adapter}". Expected: dev-runtime | single-vps | stage-vps | stage-cf`);
  }
  return { adapter, outPath };
}

async function runAdapterParity({ adapter, outPath }) {
  let devHost = null;
  let endpoints;
  let fetchImpl = fetch;
  let e2eSecret = process.env.E2E_SIGN_IN_SECRET || '';
  let operatorToken = process.env.MOSETTA_OPERATOR_TOKEN || '';

  if (adapter === 'dev-runtime') {
    devHost = await startDevRuntimeHost();
    e2eSecret = devHost.e2eSecret;
    operatorToken = devHost.operatorToken;
    endpoints = {
      frontOrigin: devHost.origin,
      authOrigin: devHost.origin,
      platformOrigin: devHost.origin,
      apiOrigin: devHost.origin,
      siteOrigin: (sub) => `${devHost.origin}/__site/${sub}`,
    };
  } else {
    const env = adapter === 'single-vps'
      ? loadCanaryEnv({ ...process.env, E2E_TARGET: 'local', LOCAL_ORIGIN_SCHEME: 'https', LOCAL_HTTPS_PORT: '443' })
      : loadCanaryEnv({ ...process.env, E2E_TARGET: adapter });
    if (adapter === 'single-vps') fetchImpl = singleVpsFetch(env.frontOrigin, process.env.E2E_VPS_HTTP_PORT);
    e2eSecret = env.e2eSignInSecret;
    if (!e2eSecret) throw new Error(`E2E_SIGN_IN_SECRET is required for --adapter ${adapter}`);
    endpoints = {
      frontOrigin: env.frontOrigin,
      authOrigin: env.authOrigin,
      platformOrigin: env.platformOrigin,
      apiOrigin: env.apiOrigin,
      siteOrigin: (sub) => env.siteOrigin(sub),
    };
  }

  const httpFetch = fetchWithCookies.bind(null, fetchImpl);
  const results = [];
  const runScenario = async (id, fn) => {
    const meta = PARITY_SCENARIOS.find((s) => s.id === id);
    const start = performance.now();
    try {
      const detail = await fn();
      const durationMs = Math.round(performance.now() - start);
      results.push({ id, category: meta.category, title: meta.title, status: 'passed', durationMs, ...(detail ? { detail } : {}) });
      console.log(`  [PASS] ${id} (${durationMs}ms)${detail ? ` — ${detail}` : ''}`);
    } catch (err) {
      const durationMs = Math.round(performance.now() - start);
      const message = err instanceof Error ? err.message : String(err);
      results.push({ id, category: meta.category, title: meta.title, status: 'failed', durationMs, error: message.slice(0, 400) });
      console.error(`  [FAIL] ${id} (${durationMs}ms) — ${message}`);
    }
  };

  const ownerJar = new CookieJar();
  const editorJar = new CookieJar();
  const subdomain = uniqueSubdomain('e2e-par');
  const siteOrigin = endpoints.siteOrigin(subdomain);
  const runTag = subdomain.slice(-6);
  const tokenLabel = `parity-${subdomain}`;
  const secretValue = `sealed-par-${crypto.randomBytes(6).toString('hex')}`;
  const plainValue = `plain-par-${runTag}`;

  let projectsModuleId = null;
  let createdSiteId = null;
  let accessToken = null;
  let mcp = null;
  let headingRef = null;
  let prefabRes = null;
  let pageRes = null;
  let savedMedia = null;
  let mediaSha = null;

  const callCabinet = async (actionName, payload) => {
    const res = await httpFetch(`${endpoints.platformOrigin}/api/server-action/${projectsModuleId}/${actionName}`, {
      jar: ownerJar,
      method: 'POST',
      headers: { origin: endpoints.platformOrigin, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs: 90_000,
    });
    const parsed = parseJson(res.text, `cabinet.${actionName}`);
    return { status: res.status, data: parsed?.output ?? parsed };
  };

  console.log(`\n=== Adapter Parity Suite (${adapter}) — ${PARITY_SCENARIOS.length} contract scenarios ===`);

  try {
    // 1. Public front & JWKS
    await runScenario('public_front_and_jwks', async () => {
      const front = await httpFetch(`${endpoints.frontOrigin}/`);
      if (front.status !== 200 || !front.text.toLowerCase().includes('mosetta')) throw new Error(`Front status=${front.status}`);
      const robots = await httpFetch(`${endpoints.frontOrigin}/robots.txt`);
      if (robots.status !== 200) throw new Error(`robots.txt status=${robots.status}`);
      const sitemap = await httpFetch(`${endpoints.frontOrigin}/sitemap.xml`);
      if (sitemap.status !== 200) throw new Error(`sitemap.xml status=${sitemap.status}`);
      const notFound = await httpFetch(`${endpoints.frontOrigin}/__parity-missing-${runTag}__`);
      if (notFound.status !== 404) throw new Error(`Expected 404, got ${notFound.status}`);
      const jwks = await httpFetch(`${endpoints.authOrigin}/.well-known/jwks.json`);
      const jwksData = parseJson(jwks.text, 'jwks');
      if (jwks.status !== 200 || !Array.isArray(jwksData?.keys) || !jwksData.keys.length) throw new Error('JWKS empty');
      return `${jwksData.keys.length} JWK(s)`;
    });

    // 2. E2E sign-in & Cabinet SSO
    await runScenario('auth_e2e_sign_in_and_sso', async () => {
      const signIn = await httpFetch(`${endpoints.authOrigin}/e2e/sign-in`, {
        jar: ownerJar,
        method: 'POST',
        headers: { authorization: `Bearer ${e2eSecret}`, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'testowner@mosetta.dev' }),
      });
      if (signIn.status !== 200) throw new Error(`Owner /e2e/sign-in returned ${signIn.status}`);
      await establishSession(httpFetch, ownerJar, endpoints.platformOrigin, endpoints.authOrigin);
      const desc = await httpFetch(`${endpoints.platformOrigin}/api/server-action/`, { jar: ownerJar, headers: { accept: 'application/json' } });
      if (desc.status !== 200) throw new Error(`Cabinet /api/server-action/ returned ${desc.status}`);
      const mods = parseJson(desc.text, 'cabinet.actions');
      const list = Array.isArray(mods) ? mods : (mods?.modules ?? []);
      const mod = list.find((m) => Array.isArray(m?.actions) && m.actions.some((a) => a === 'createSite' || a?.name === 'createSite'));
      projectsModuleId = mod?.module ?? mod?.id ?? mod?.moduleId ?? null;
      if (!projectsModuleId) throw new Error('Cabinet createSite module not found');
      return `module=${projectsModuleId}`;
    });

    // 3. Site provision & catalog blocks
    await runScenario('site_provision_and_blocks', async () => {
      let acct = (await callCabinet('myAccount', {})).data;
      if (!acct?.ok || !acct?.account) throw new Error('myAccount failed');
      if (acct.account.owned >= acct.account.limit) {
        for (const old of (acct.account.projects ?? []).filter((p) => /^e2e-(par|api)-/.test(p.subdomain))) {
          await callCabinet('removeSite', { id: old.id, confirm: old.subdomain });
        }
      }
      const created = (await callCabinet('createSite', { requestId: crypto.randomUUID(), subdomain })).data;
      if (!created?.ok || !created?.id) throw new Error(`createSite failed: ${JSON.stringify(created)}`);
      createdSiteId = created.id;

      for (let attempt = 1; attempt <= 4; attempt++) {
        try {
          const home = await httpFetch(`${siteOrigin}/`, { timeoutMs: 35_000 });
          if (home.status === 200) break;
          if (attempt === 4) throw new Error(`Site home returned ${home.status}`);
        } catch (err) {
          if (attempt === 4) throw err;
          await sleep(3_000);
        }
      }
      await establishSession(httpFetch, ownerJar, siteOrigin, endpoints.authOrigin, { requireEditor: true });
      accessToken = await mintProgramToken(httpFetch, ownerJar, endpoints.authOrigin, { subdomain, label: tokenLabel });
      mcp = createMcpClient(endpoints.apiOrigin, accessToken, fetchImpl);
      await mcp.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'parity', version: '1.0.0' } });
      const blocks = await mcp.callTool('list_blocks', { site: subdomain });
      const blockList = blocks?.blocks ?? blocks?.items ?? [];
      const h = blockList.find((b) => b?.name === 'heading' || (typeof b?.reference === 'string' && /\/heading(?:\/component)?$/.test(b.reference)));
      if (!h?.reference) throw new Error('list_blocks missing heading block');
      headingRef = h.reference;
      await mcp.callTool('describe_block', { site: subdomain, reference: headingRef });
      return `site=${subdomain}`;
    });

    // 4. Palette push / sources check
    await runScenario('palette_push_sources_check', async () => {
      const palBase = `${endpoints.apiOrigin}/v1/palettes/${encodeURIComponent(subdomain)}`;
      const authH = { authorization: `Bearer ${accessToken}` };
      const initRes = await httpFetch(`${palBase}/sources`, { headers: authH });
      if (initRes.status !== 200) throw new Error(`GET /sources returned ${initRes.status}`);
      const initSnap = parseJson(initRes.text, 'sources.get')?.snapshot ?? null;
      const writeRes = await httpFetch(`${palBase}/sources`, {
        method: 'POST',
        headers: { ...authH, 'content-type': 'application/json' },
        body: JSON.stringify({
          base: initSnap,
          write: {
            'tiles/parityBadge/parityBadge.component.tsx': "import { defineComponentSide } from '@mosetta/react';\nexport default defineComponentSide({ Component() { return <section data-test-id=\"parity-badge\"><p>ok</p></section>; }, defaultSettings() { return {}; } });\n",
          },
        }),
      });
      if (writeRes.status !== 200) throw new Error(`POST /sources returned ${writeRes.status}`);
      const writtenSnap = parseJson(writeRes.text, 'sources.write')?.snapshot;
      const chk = await httpFetch(`${palBase}/check`, {
        method: 'POST',
        headers: { ...authH, 'content-type': 'application/json' },
        body: JSON.stringify({ snapshot: writtenSnap }),
        timeoutMs: 120_000,
      });
      if (chk.status !== 200) throw new Error(`POST /check returned ${chk.status}: ${chk.text.slice(0, 200)}`);
      const chkData = parseJson(chk.text, 'sources.check');
      if (chkData?.ok === false) throw new Error(`POST /check ok=false: ${chk.text.slice(0, 200)}`);
      return `snapshot=${writtenSnap}`;
    });

    // 5. Prefab create & publish
    await runScenario('prefab_create_and_publish', async () => {
      prefabRes = await mcp.callTool('create_prefab', {
        site: subdomain,
        scopeId: 'common',
        name: 'parCard',
        children: [{ id: 'cardTitle', reference: headingRef, settings: { text: `Parity Prefab ${runTag}`, level: 2 } }],
        fields: [{ node: 'cardTitle', setting: 'text', label: 'Title' }],
      });
      if (!prefabRes?.draftId || !prefabRes?.target || !prefabRes?.reference) throw new Error('create_prefab incomplete');
      await mcp.callTool('publish_page', {
        site: subdomain,
        name: 'parCard',
        kind: 'prefabs',
        target: prefabRes.target,
        draftId: prefabRes.draftId,
        title: 'Parity Card v1',
      });
      const listed = await mcp.callTool('list_pages', { site: subdomain, kind: 'prefabs' });
      if (!JSON.stringify(listed).includes('parCard')) throw new Error('Published prefab missing from list_pages');
      return prefabRes.reference;
    });

    // 6. Page create, edit, publish & SSR HTML
    await runScenario('page_create_edit_publish_ssr', async () => {
      pageRes = await mcp.callTool('create_page', {
        site: subdomain,
        scopeId: 'common',
        name: 'parityPage',
        pattern: '/parity-page',
        meta: { title: `Parity Page ${runTag}`, description: 'Adapter parity test page' },
        children: [{ id: 'pHead', reference: headingRef, settings: { text: `Initial Parity ${runTag}`, level: 1 }, children: [] }],
      });
      const edited = await mcp.callTool('edit_draft', {
        site: subdomain,
        name: 'parityPage',
        target: pageRes.target,
        draftId: pageRes.draftId,
        seq: pageRes.seq ?? 1,
        ops: [
          { op: 'set', node: 'pHead', path: ['text'], value: `Live Parity ${runTag}` },
          { op: 'meta', meta: { title: `Live Parity Title ${runTag}` } },
        ],
      });
      if ((edited?.seq ?? 0) < 2) throw new Error(`Expected seq >= 2, got ${edited?.seq}`);
      await mcp.callTool('publish_page', {
        site: subdomain,
        name: 'parityPage',
        target: edited.target ?? pageRes.target,
        draftId: pageRes.draftId,
        title: 'Parity v1',
      });
      const live = await httpFetch(`${siteOrigin}/parity-page`);
      if (live.status !== 200 || !live.text.includes(`Live Parity ${runTag}`)) {
        throw new Error(`Published SSR page status=${live.status}, missing content`);
      }
      const sm = await httpFetch(`${siteOrigin}/sitemap.xml`);
      if (sm.status !== 200 || !sm.text.includes('/parity-page')) throw new Error('Sitemap missing /parity-page');
      return `rev=1 SSR 200`;
    });

    // 7. Concurrent edit CAS conflict (stale seq MUST fail without clobbering!)
    await runScenario('concurrent_edit_cas_conflict', async () => {
      const readRes = await mcp.callTool('read_page', { site: subdomain, name: 'parityPage' });
      const draft = await mcp.callTool('create_draft', { site: subdomain, name: 'parityPage', target: readRes.target ?? pageRes.target });
      const baseSeq = draft.seq ?? 1;
      const first = await mcp.callTool('edit_draft', {
        site: subdomain,
        name: 'parityPage',
        target: draft.target ?? readRes.target,
        draftId: draft.draftId,
        seq: baseSeq,
        ops: [{ op: 'set', node: 'pHead', path: ['text'], value: `Winner Edit ${runTag}` }],
      });
      if ((first?.seq ?? 0) <= baseSeq) throw new Error('First edit did not bump seq');

      // Second writer uses stale baseSeq — MUST fail with CAS conflict!
      const conflict = await mcp.callTool('edit_draft', {
        site: subdomain,
        name: 'parityPage',
        target: draft.target ?? readRes.target,
        draftId: draft.draftId,
        seq: baseSeq,
        ops: [{ op: 'set', node: 'pHead', path: ['text'], value: `Stale Loser ${runTag}` }],
      }, { allowError: true });
      if (!conflict?.isError) {
        throw new Error(`Stale seq (${baseSeq}) edit succeeded instead of CAS conflict!`);
      }
      pageRes = { ...pageRes, previewDraftId: draft.draftId, previewTarget: draft.target ?? readRes.target };
      return `stale seq=${baseSeq} rejected cleanly`;
    });

    // 8. Share preview & isolation
    await runScenario('preview_share_and_isolation', async () => {
      const shared = await mcp.callTool('share_preview', {
        site: subdomain,
        name: 'parityPage',
        draftId: pageRes.previewDraftId,
        hours: 1,
      });
      if (!shared?.url) throw new Error('share_preview returned no URL');
      const anonJar = new CookieJar();
      let cur = shared.url;
      let html = null;
      for (let hop = 0; hop < 5; hop++) {
        const step = await httpFetch(cur, { jar: anonJar });
        if (step.status === 200) { html = step.text; break; }
        if (step.status >= 300 && step.status < 400) cur = new URL(step.res.headers.get('location') ?? '', cur).toString();
        else throw new Error(`Preview redirect returned ${step.status}`);
      }
      if (!html || !html.includes(`Winner Edit ${runTag}`)) throw new Error('Preview HTML missing draft edit');
      await mcp.callTool('discard_draft', { site: subdomain, name: 'parityPage', target: pageRes.previewTarget, draftId: pageRes.previewDraftId });
      return 'anonymous preview 200 + discarded';
    });

    // 9. Private media upload & auth guard
    await runScenario('media_private_upload_and_auth', async () => {
      mediaSha = crypto.createHash('sha256').update(SYNTHETIC_PNG).digest('hex');
      const ticket = await mcp.callTool('media_upload_url', {
        site: subdomain,
        scopeId: 'common',
        name: `parity-${runTag}.png`,
        type: 'image/png',
        size: SYNTHETIC_PNG.byteLength,
        sha256: mediaSha,
      });
      if (!ticket?.ticket || !ticket?.upload?.url) throw new Error('media_upload_url incomplete');
      const put = await httpFetch(ticket.upload.url, {
        method: ticket.upload.method || 'PUT',
        headers: ticket.upload.headers ?? {},
        body: SYNTHETIC_PNG,
      });
      if (put.status < 200 || put.status >= 300) throw new Error(`Media presigned PUT returned ${put.status}`);
      savedMedia = await mcp.callTool('complete_media', { site: subdomain, ticket: ticket.ticket });
      if (!savedMedia?.resourceId || !savedMedia?.incarnation) throw new Error('complete_media incomplete');

      const resUrl = `${siteOrigin}/__mosetta__/media/resource/${encodeURIComponent(savedMedia.resourceId)}/${encodeURIComponent(savedMedia.incarnation)}`;
      const anonGet = await httpFetch(resUrl);
      if (anonGet.status !== 401 && anonGet.status !== 403) {
        throw new Error(`Private media accessible anonymously! status=${anonGet.status}`);
      }
      const ownerGet = await httpFetch(resUrl, { jar: ownerJar });
      if (ownerGet.status !== 200 || !ownerGet.buf.equals(SYNTHETIC_PNG)) {
        throw new Error(`Owner private media read failed: status=${ownerGet.status}, bytes=${ownerGet.buf.length}`);
      }
      return `anon=${anonGet.status}, owner=200 (${SYNTHETIC_PNG.byteLength}B)`;
    });

    // 10. Public media publish & SHA-256 sync list
    await runScenario('media_publish_and_sync_list', async () => {
      const pub = await mcp.callTool('publish_media', {
        site: subdomain,
        resourceId: savedMedia.resourceId,
        incarnation: savedMedia.incarnation,
      });
      if (!pub?.url) throw new Error('publish_media returned no URL');
      const cdn = await httpFetch(pub.url);
      if (cdn.status !== 200 || !cdn.buf.equals(SYNTHETIC_PNG)) {
        throw new Error(`Public media CDN GET failed: status=${cdn.status}`);
      }
      const listRes = await httpFetch(`${siteOrigin}/__mosetta__/media/list`, {
        jar: ownerJar,
        method: 'POST',
        headers: { origin: siteOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ sha256: mediaSha }),
      });
      if (listRes.status !== 200) throw new Error(`POST /__mosetta__/media/list returned ${listRes.status}`);
      const listData = parseJson(listRes.text, 'media.list');
      const items = listData?.items ?? [];
      if (!items.some((i) => i.sha256 === mediaSha)) throw new Error('SHA-256 dedup list missing uploaded asset');
      return `CDN 200 + sha256 dedup matched`;
    });

    // 11. Secrets seal & mask
    await runScenario('secrets_seal_and_mask', async () => {
      const secretsUrl = `${endpoints.platformOrigin}/__mosetta__/sites/${encodeURIComponent(subdomain)}/secrets`;
      const scope = `/${subdomain}`;
      const put1 = await httpFetch(secretsUrl, {
        jar: ownerJar,
        method: 'PUT',
        headers: { origin: endpoints.platformOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ scope, name: 'PARITY_SECRET', value: secretValue, secret: true }),
      });
      const put2 = await httpFetch(secretsUrl, {
        jar: ownerJar,
        method: 'PUT',
        headers: { origin: endpoints.platformOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ scope, name: 'PARITY_PLAIN', value: plainValue, secret: false }),
      });
      if (put1.status !== 200 || put2.status !== 200) throw new Error(`Secrets PUT failed (${put1.status}/${put2.status})`);
      const list = await httpFetch(secretsUrl, { jar: ownerJar });
      if (list.status !== 200) throw new Error(`Secrets GET returned ${list.status}`);
      if (!list.text.includes('PARITY_SECRET') || !list.text.includes(plainValue)) throw new Error('Secrets list missing entries');
      if (list.text.includes(secretValue)) throw new Error('SECURITY: sealed secret leaked in GET response');
      return 'sealed masked, plain readable';
    });

    // 12. ServerAction auth guard & input validation
    await runScenario('server_action_auth_and_schema', async () => {
      const unauth = await httpFetch(`${endpoints.platformOrigin}/api/server-action/${projectsModuleId}/myAccount`, {
        method: 'POST',
        headers: { origin: endpoints.platformOrigin, 'content-type': 'application/json', accept: 'application/json' },
        body: '{}',
      });
      let unauthParsed = null;
      try { unauthParsed = JSON.parse(unauth.text); } catch { /* non-JSON 401/403 */ }
      const unauthRejected = unauth.status === 401 || unauth.status === 403 || unauthParsed?.ok === false;
      if (!unauthRejected) {
        throw new Error(`Unauth action expected 401/403 or {ok:false}, got ${unauth.status}: ${unauth.text.slice(0, 160)}`);
      }
      const invalid = await callCabinet('createSite', { requestId: crypto.randomUUID(), subdomain: 'INVALID UPPER!!' });
      if (invalid.status === 200 && invalid.data?.ok === true) throw new Error('Invalid subdomain accepted by createSite');
      const ok = await callCabinet('myAccount', {});
      if (ok.status !== 200 || !ok.data?.ok) throw new Error(`Authenticated myAccount failed (${ok.status})`);
      const unauthLabel = unauthParsed?.code ? `${unauth.status}/${unauthParsed.code}` : String(unauth.status);
      return `unauth=${unauthLabel}, invalid rejected, auth=200`;
    });

    // 13. RBAC (Owner vs non-member editor vs anonymous)
    await runScenario('rbac_owner_vs_editor_vs_anon', async () => {
      const anonMembers = await httpFetch(`${siteOrigin}/__mosetta__/members`);
      if (anonMembers.status !== 401 && anonMembers.status !== 403) throw new Error(`Anon /members expected 401/403, got ${anonMembers.status}`);

      // Sign in as testeditor@mosetta.dev (NOT a member of this freshly created site!)
      const edSignIn = await httpFetch(`${endpoints.authOrigin}/e2e/sign-in`, {
        jar: editorJar,
        method: 'POST',
        headers: { authorization: `Bearer ${e2eSecret}`, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'testeditor@mosetta.dev' }),
      });
      if (edSignIn.status !== 200) throw new Error(`Editor /e2e/sign-in returned ${edSignIn.status}`);
      await establishSession(httpFetch, editorJar, siteOrigin, endpoints.authOrigin, { requireEditor: false });
      const edMembers = await httpFetch(`${siteOrigin}/__mosetta__/members`, { jar: editorJar });
      if (edMembers.status !== 403) throw new Error(`Non-member editor /members expected 403, got ${edMembers.status}`);

      // Owner defines and deletes custom role
      const ownMembers = await httpFetch(`${siteOrigin}/__mosetta__/members`, { jar: ownerJar });
      if (ownMembers.status !== 200) throw new Error(`Owner /members returned ${ownMembers.status}`);
      const membersData = parseJson(ownMembers.text, 'members');
      const rev = membersData.revision ?? 1;
      const def = await httpFetch(`${siteOrigin}/__mosetta__/members`, {
        jar: ownerJar,
        method: 'POST',
        headers: { origin: siteOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({
          revision: rev,
          change: {
            do: 'define',
            role: {
              ...(membersData.projectId ? { projectId: membersData.projectId } : {}),
              id: 'parity-reviewer',
              title: 'Parity Reviewer',
              allowances: [{ permission: 'content.read', scopeId: 'common' }],
              includes: [],
            },
          },
        }),
      });
      if (def.status !== 200) throw new Error(`Owner define role returned ${def.status}: ${def.text.slice(0, 200)}`);
      const rev2 = parseJson(def.text, 'members.define').revision ?? (rev + 1);
      const del = await httpFetch(`${siteOrigin}/__mosetta__/members`, {
        jar: ownerJar,
        method: 'POST',
        headers: { origin: siteOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ revision: rev2, change: { do: 'delete', roleId: 'parity-reviewer' } }),
      });
      if (del.status !== 200) throw new Error(`Owner delete role returned ${del.status}`);
      return `anon=${anonMembers.status}, non-member=403, owner CRUD=200`;
    });

    // 14. PM-0003 Upgrade plan, batches & rollback contract
    await runScenario('upgrade_plan_and_rollback', async () => {
      const plan = await mcp.callTool('plan_upgrade', { site: subdomain, palette: '@mosetta/ui-kit-react' });
      const summary = plan?.plan?.summary ?? plan?.summary;
      if (!summary || typeof summary.totalEntities !== 'number') {
        throw new Error(`plan_upgrade returned unexpected payload: ${JSON.stringify(plan).slice(0, 240)}`);
      }
      const batches = await mcp.callTool('list_upgrade_batches', { site: subdomain });
      if (!Array.isArray(batches?.batches)) throw new Error('list_upgrade_batches missing batches array');
      return `entities=${summary.totalEntities} (green=${summary.green}, yellow=${summary.yellow}, red=${summary.red})`;
    });

    // 15. Catch mismatched SSR traces, missing browser credentials and broken beacon forwarding.
    await runScenario('telemetry_trace_id_and_query', async () => {
      const traceId = `019b1234-5678-7abc-8def-${crypto.randomBytes(6).toString('hex')}`;
      const page = await httpFetch(`${siteOrigin}/`, { headers: { 'x-mosetta-trace-id': traceId } });
      if (page.status !== 200 || page.res.headers.get('x-mosetta-trace-id') !== traceId) {
        throw new Error(`SSR did not preserve the request trace (HTTP ${page.status})`);
      }
      const script = /<script\b[^>]*\bid="mosettaTelemetry"[^>]*>([\s\S]*?)<\/script>/i.exec(page.text);
      const origin = new URL(siteOrigin).origin;
      const events = [{ name: 'parity.probe', kind: 'event', stage: 'client', attrs: { adapter } }];
      const send = (token, source = origin) => httpFetch(`${siteOrigin}/__mosetta__/t`, {
        method: 'POST',
        headers: { origin: source, 'content-type': 'text/plain;charset=UTF-8', 'x-mosetta-trace-id': traceId },
        body: JSON.stringify({ token, events }),
      });
      const denied = await send('invalid');
      if (!script) {
        if (denied.status !== 503) throw new Error(`Missing SSR token without an unconfigured sink (HTTP ${denied.status})`);
        return 'SSR trace preserved, unconfigured beacon rejected (503)';
      }
      if (denied.status !== 403) throw new Error(`Invalid beacon token expected 403, got ${denied.status}`);
      const config = JSON.parse(script[1]);
      if (config.ingestUrl !== '/__mosetta__/t' || config.traceId !== traceId || !config.ingestToken) {
        throw new Error('SSR supplied invalid first-party beacon settings');
      }
      const foreign = await send(config.ingestToken, 'https://other.invalid');
      if (foreign.status !== 403) throw new Error(`Cross-origin beacon expected 403, got ${foreign.status}`);
      const accepted = await send(config.ingestToken);
      if (accepted.status !== 202 || JSON.parse(accepted.text).accepted !== 1 || accepted.res.headers.get('x-mosetta-trace-id') !== traceId) {
        throw new Error(`Signed beacon did not accept one correlated event (HTTP ${accepted.status})`);
      }
      const catalog = await mcp.rpc('tools/list', { site: subdomain });
      const tools = catalog.result?.tools;
      if (!Array.isArray(tools)) throw new Error('Site MCP tool discovery failed');
      const names = new Set(tools.map((tool) => tool.name));
      const expected = ['telemetry_schema', 'telemetry_query', 'site_health', 'lookup_trace', 'list_dashboards', 'save_dashboard'];
      if (!expected.some((name) => names.has(name))) return 'SSR trace preserved, signed beacon accepted, optional palette tools absent';
      if (!expected.every((name) => names.has(name))) throw new Error('Incomplete site telemetry MCP tool catalog');
      for (let attempt = 0; attempt < 10; attempt++) {
        const trace = await mcp.callTool('lookup_trace', { site: subdomain, traceId });
        if (trace.rows?.some((row) => row.traceId === traceId && row.name === 'parity.probe' && row.stage === 'client')) {
          return 'SSR trace preserved, signed event found through lookup_trace';
        }
        await sleep(1000);
      }
      throw new Error('Accepted browser event did not reach the trace returned by the palette');
    });

    // 16. PM-0035 Operator GC fail-closed auth & dry-run
    await runScenario('operator_gc_dry_run', async () => {
      const unauth = await httpFetch(`${endpoints.apiOrigin}/v1/operator/gc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun: true, project: subdomain }),
      });
      if (unauth.status !== 401 && unauth.status !== 403) {
        throw new Error(`Unauth POST /v1/operator/gc expected 401/403, got ${unauth.status}`);
      }
      const nonOp = await httpFetch(`${endpoints.apiOrigin}/v1/operator/gc`, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun: true, project: subdomain }),
      });
      if (nonOp.status !== 403 && nonOp.status !== 401) {
        throw new Error(`Non-operator POST /v1/operator/gc expected 403, got ${nonOp.status}`);
      }
      if (operatorToken) {
        const opRes = await httpFetch(`${endpoints.apiOrigin}/v1/operator/gc`, {
          method: 'POST',
          headers: { authorization: `Bearer ${operatorToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ dryRun: true, project: subdomain }),
          timeoutMs: 60_000,
        });
        if (opRes.status !== 200) throw new Error(`Operator GC dry-run returned ${opRes.status}: ${opRes.text.slice(0, 240)}`);
        const gc = parseJson(opRes.text, 'operator.gc');
        if (!gc?.ok || gc.dryRun !== true || gc.applied !== false || gc.summary?.deletedObjects !== 0) {
          throw new Error(`Unexpected GC dry-run payload: ${opRes.text.slice(0, 240)}`);
        }
        return `unauth=${unauth.status}, nonOp=${nonOp.status}, opDryRun=200 (scanned=${gc.summary.projectsScanned}, planned=${gc.summary.totalDeleteObjects})`;
      }
      return `unauth=${unauth.status}, nonOp=${nonOp.status} (fail-closed verified)`;
    });

    // 17. PM-0070 Cross-palette extensions broker & toggle endpoint contract
    await runScenario('cross_palette_extensions_contract', async () => {
      const badPoint = await httpFetch(`${siteOrigin}/api/server-action/extension-point`, {
        jar: ownerJar,
        method: 'POST',
        headers: { origin: siteOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ point: 'not-namespaced', input: {} }),
      });
      if (badPoint.status !== 400) {
        throw new Error(`Invalid extension point expected 400, got ${badPoint.status}: ${badPoint.text.slice(0, 200)}`);
      }
      const validPoint = await httpFetch(`${siteOrigin}/api/server-action/extension-point`, {
        jar: ownerJar,
        method: 'POST',
        headers: { origin: siteOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ point: 'mosetta.entity-badges', input: { entities: [] } }),
      });
      if (validPoint.status !== 200) {
        throw new Error(`Valid extension point expected 200, got ${validPoint.status}: ${validPoint.text.slice(0, 200)}`);
      }
      const payload = parseJson(validPoint.text, 'extension-point');
      if (payload?.point !== 'mosetta.entity-badges' || !Array.isArray(payload?.results)) {
        throw new Error(`Unexpected extension-point payload: ${validPoint.text.slice(0, 200)}`);
      }
      const extGet = await httpFetch(`${siteOrigin}/__mosetta__/distributions/extensions?palette=${encodeURIComponent('@mosetta/editor')}`, {
        jar: ownerJar,
      });
      if (extGet.status !== 200) {
        throw new Error(`GET /__mosetta__/distributions/extensions expected 200, got ${extGet.status}: ${extGet.text.slice(0, 200)}`);
      }
      const extSnap = parseJson(extGet.text, 'distributions.extensions');
      if (extSnap?.palette !== '@mosetta/editor' || extSnap?.owner !== true || !Array.isArray(extSnap?.slots) || !Array.isArray(extSnap?.points)) {
        throw new Error(`Unexpected extensions snapshot: ${extGet.text.slice(0, 200)}`);
      }
      const nonMemberExt = await httpFetch(`${siteOrigin}/__mosetta__/distributions/extensions?palette=${encodeURIComponent('@mosetta/editor')}`, {
        jar: editorJar,
      });
      if (nonMemberExt.status !== 403 && nonMemberExt.status !== 401) {
        throw new Error(`Non-member GET extensions expected 403/401, got ${nonMemberExt.status}`);
      }
      const undeclaredPatch = await httpFetch(`${siteOrigin}/__mosetta__/distributions/extensions?palette=${encodeURIComponent('@mosetta/editor')}`, {
        jar: ownerJar,
        method: 'PATCH',
        headers: { origin: siteOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'slot', name: 'demo.undeclared.slot', enabled: false }),
      });
      if (undeclaredPatch.status !== 400) {
        throw new Error(`Undeclared extension PATCH expected 400, got ${undeclaredPatch.status}: ${undeclaredPatch.text.slice(0, 200)}`);
      }
      return `badPoint=400, batch=200(results=${payload.results.length}), extGet=200, nonMember=${nonMemberExt.status}, undeclaredPatch=400`;
    });

    // 18. Token revocation & site cleanup
    await runScenario('token_revocation_and_cleanup', async () => {
      const revoked = await revokeProgramToken(httpFetch, ownerJar, endpoints.authOrigin, tokenLabel);
      if (!revoked) throw new Error('Failed to revoke program token via /account/revoke');
      let saw401 = false;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const probe = await httpFetch(`${endpoints.apiOrigin}/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
        });
        if (probe.status === 401) { saw401 = true; break; }
        await sleep(1_500);
      }
      if (!saw401) throw new Error('Revoked program token was not rejected with 401 within 20s');
      accessToken = null;

      const rm = (await callCabinet('removeSite', { id: createdSiteId, confirm: subdomain })).data;
      if (!rm?.ok) throw new Error(`removeSite failed: ${JSON.stringify(rm)}`);
      createdSiteId = null;

      let saw404 = false;
      const retDeadline = Date.now() + 15_000;
      while (Date.now() < retDeadline) {
        const probe = await httpFetch(`${siteOrigin}/`);
        if (probe.status === 404) { saw404 = true; break; }
        await sleep(1_000);
      }
      if (!saw404) throw new Error('Retired site did not return 404 within 15s');
      return 'token revoked (401) & site retired (404)';
    });
  } finally {
    if (accessToken) {
      await revokeProgramToken(httpFetch, ownerJar, endpoints.authOrigin, tokenLabel).catch(() => {});
    }
    if (createdSiteId && projectsModuleId) {
      await callCabinet('removeSite', { id: createdSiteId, confirm: subdomain }).catch(() => {});
    }
    if (devHost) await devHost.stop();
  }

  const passed = results.filter((r) => r.status === 'passed').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  const report = {
    schemaVersion: 1,
    adapter,
    timestamp: new Date().toISOString(),
    sha: process.env.GITHUB_SHA || null,
    runId: process.env.GITHUB_RUN_ID || null,
    total: PARITY_SCENARIOS.length,
    passed,
    failed,
    ok: failed === 0 && passed === PARITY_SCENARIOS.length,
    scenarios: results,
  };

  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(path.resolve(outPath), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(`Wrote parity report to ${outPath}`);
  }
  console.log(`\nParity Summary (${adapter}): ${passed}/${PARITY_SCENARIOS.length} passed, ${failed} failed.`);
  if (!report.ok) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runAdapterParity(parseCliArgs(process.argv.slice(2))).catch((err) => {
    console.error(`adapterParity fatal error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
