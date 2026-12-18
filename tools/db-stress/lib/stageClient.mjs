import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { assertNonProductionUrl, sanitizeText } from './safety.mjs';

/**
 * Minimal in-memory cookie jar for headless pure-Node HTTP sessions against stage-vps / stage-cf.
 */
export class CookieJar {
  constructor() {
    this.store = new Map();
  }

  ingestResponse(urlString, response) {
    const url = new URL(urlString);
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];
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

      for (let i = 1; i < parts.length; i += 1) {
        const attr = parts[i];
        const aEq = attr.indexOf('=');
        const k = (aEq >= 0 ? attr.slice(0, aEq) : attr).trim().toLowerCase();
        const v = aEq >= 0 ? attr.slice(aEq + 1).trim() : '';
        if (k === 'domain' && v) {
          domain = v.replace(/^\./, '').toLowerCase();
          hostOnly = false;
        } else if (k === 'path' && v) {
          cookiePath = v;
        } else if (k === 'secure') {
          secure = true;
        } else if (k === 'max-age') {
          const secs = Number(v);
          if (Number.isFinite(secs)) {
            expiresMs = secs <= 0 ? 0 : Date.now() + secs * 1000;
          }
        } else if (k === 'expires' && v) {
          const parsed = Date.parse(v);
          if (!Number.isNaN(parsed)) expiresMs = parsed;
        }
      }

      const key = `${domain}|${cookiePath}|${name}`;
      if (expiresMs !== null && expiresMs <= Date.now()) {
        this.store.delete(key);
      } else {
        this.store.set(key, { name, value, domain, hostOnly, path: cookiePath, secure, expiresMs });
      }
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
      if (c.expiresMs !== null && c.expiresMs <= now) {
        this.store.delete(key);
        continue;
      }
      if (c.secure && !isHttps) continue;
      const domainMatch = c.hostOnly
        ? host === c.domain
        : host === c.domain || host.endsWith(`.${c.domain}`);
      if (!domainMatch) continue;
      const pathMatch = pathname === c.path
        || pathname.startsWith(c.path.endsWith('/') ? c.path : `${c.path}/`)
        || c.path === '/';
      if (!pathMatch) continue;
      matched.push(`${c.name}=${c.value}`);
    }
    return matched.join('; ');
  }
}

/**
 * LIFO cleanup tracker ensuring temporary sites, program tokens, and Docker resources are torn down
 * even when a scenario fails mid-flight.
 */
export class CleanupTracker {
  constructor() {
    this.tasks = [];
  }

  register(label, fn) {
    this.tasks.push({ label, fn });
  }

  async runAll() {
    const results = [];
    while (this.tasks.length > 0) {
      const task = this.tasks.pop();
      try {
        await task.fn();
        results.push({ label: task.label, ok: true });
      } catch (error) {
        results.push({
          label: task.label,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return results;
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

export function uniqueStressSubdomain(tag = 's') {
  const cleanTag = String(tag).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6) || 's';
  const stamp = Date.now().toString(36).slice(-5);
  const rand = crypto.randomBytes(2).toString('hex');
  return `stress-${cleanTag}-${stamp}-${rand}`.toLowerCase();
}

/**
 * Headless HTTP client for stage-vps (`mosetta.link`) and stage-cf (`mosetta.dev`).
 * Every single request passes through `assertNonProductionUrl` (fail-closed).
 */
export class StageClient {
  constructor({ targetConfig, e2eSecret, email = 'testowner@mosetta.dev', fetchImpl = globalThis.fetch }) {
    this.target = targetConfig;
    this.e2eSecret = e2eSecret;
    this.email = email;
    this.fetchImpl = fetchImpl;
    this.jar = new CookieJar();
    this.projectsModuleId = null;
    this.secretsToRedact = [e2eSecret];
  }

  redact(text) {
    return sanitizeText(text, this.secretsToRedact);
  }

  async request(url, {
    method = 'GET',
    headers = {},
    body = undefined,
    useJar = true,
    redirect = 'manual',
    timeoutMs = 30_000,
    sameOrigin = true,
  } = {}) {
    assertNonProductionUrl(url, `StageClient.${method}`);
    const reqHeaders = new Headers(headers);
    if (useJar) {
      const cookie = this.jar.headerFor(url);
      if (cookie) reqHeaders.set('cookie', cookie);
      if (!reqHeaders.has('sec-fetch-site') && sameOrigin) {
        reqHeaders.set('sec-fetch-site', 'same-origin');
      }
    }

    const start = performance.now();
    try {
      const res = await this.fetchImpl(url, {
        method,
        headers: reqHeaders,
        body,
        redirect,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      const durationMs = performance.now() - start;
      if (useJar) this.jar.ingestResponse(url, res);
      return {
        ok: res.ok,
        status: res.status,
        headers: res.headers,
        text,
        durationMs,
        cfRay: res.headers.get('cf-ray') ?? '',
        serverTiming: res.headers.get('server-timing') ?? '',
        node: res.headers.get('x-mosetta-node') ?? res.headers.get('x-vps-node') ?? '',
      };
    } catch (error) {
      const durationMs = performance.now() - start;
      return {
        ok: false,
        status: 0,
        headers: new Headers(),
        text: '',
        durationMs,
        cfRay: '',
        serverTiming: '',
        node: '',
        networkError: this.redact(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  async signIn() {
    const res = await this.request(`${this.target.authOrigin}/e2e/sign-in`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.e2eSecret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email: this.email }),
    });
    if (res.status !== 200) {
      throw new Error(`POST ${this.target.authOrigin}/e2e/sign-in failed with HTTP ${res.status}: ${this.redact(res.text.slice(0, 240))}`);
    }
    await this.establishSession(this.target.platformOrigin);
    await this.discoverCabinetModule();
  }

  async establishSession(origin, { requireProjectEditor = false } = {}) {
    let currentUrl = `${origin}/__mosetta__/identity/start?return=%2F`;
    for (let hop = 0; hop < 12; hop += 1) {
      const step = await this.request(currentUrl, { redirect: 'manual' });
      if (step.status < 300 || step.status >= 400) break;
      const loc = step.headers.get('location');
      if (!loc) break;
      const next = new URL(loc, currentUrl);
      if (next.origin !== new URL(origin).origin && next.origin !== new URL(this.target.authOrigin).origin) {
        throw new Error(`Unexpected SSO redirect to ${next.origin}`);
      }
      currentUrl = next.toString();
      if (currentUrl === `${origin}/` || currentUrl.startsWith(`${origin}/?`)) break;
    }
    if (!requireProjectEditor) {
      const cookie = this.jar.headerFor(origin);
      if (!cookie.includes('mosetta-session=')) {
        throw new Error(`Host session cookie not established on ${origin}`);
      }
      return null;
    }
    const proj = await this.request(`${origin}/__mosetta__/project`);
    if (proj.status !== 200) {
      throw new Error(`GET ${origin}/__mosetta__/project returned HTTP ${proj.status}`);
    }
    const data = JSON.parse(proj.text);
    if (!data?.signedIn?.id) {
      throw new Error(`Session not signed in on ${origin}`);
    }
    return data;
  }

  async discoverCabinetModule() {
    const desc = await this.request(`${this.target.platformOrigin}/api/server-action/`, {
      headers: { accept: 'application/json' },
    });
    if (desc.status !== 200) {
      throw new Error(`GET ${this.target.platformOrigin}/api/server-action/ returned HTTP ${desc.status}`);
    }
    const mods = JSON.parse(desc.text);
    const list = Array.isArray(mods) ? mods : (mods?.modules ?? []);
    const mod = list.find(
      (m) => Array.isArray(m?.actions) && m.actions.some((a) => a === 'createSite' || a?.name === 'createSite'),
    );
    const moduleId = mod?.module ?? mod?.id ?? mod?.moduleId ?? null;
    if (!moduleId) {
      throw new Error('Could not find Cabinet projects module exposing createSite');
    }
    this.projectsModuleId = moduleId;
    return moduleId;
  }

  async callCabinet(actionName, payload = {}, { timeoutMs = 90_000 } = {}) {
    if (!this.projectsModuleId) await this.discoverCabinetModule();
    const url = `${this.target.platformOrigin}/api/server-action/${this.projectsModuleId}/${actionName}`;
    const res = await this.request(url, {
      method: 'POST',
      headers: {
        origin: this.target.platformOrigin,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
      timeoutMs,
    });
    let parsed = null;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      parsed = null;
    }
    return {
      ...res,
      data: parsed?.output ?? parsed,
    };
  }

  async myAccount() {
    const res = await this.callCabinet('myAccount', {}, { timeoutMs: 30_000 });
    if (res.status !== 200 || !res.data?.ok || !res.data?.account) {
      throw new Error(`cabinet.myAccount failed (HTTP ${res.status}): ${this.redact(res.text.slice(0, 240))}`);
    }
    return res.data.account;
  }

  async cleanupStaleStressSites(prefix = 'stress-') {
    const account = await this.myAccount();
    const stale = (account.projects ?? []).filter((p) => p.subdomain?.startsWith(prefix));
    for (const site of stale) {
      await this.retireSite(site.id, site.subdomain);
    }
    return stale.length;
  }

  async createSite(subdomain, { cleanupTracker = null } = {}) {
    const res = await this.callCabinet(
      'createSite',
      { requestId: crypto.randomUUID(), subdomain },
      { timeoutMs: 120_000 },
    );
    if (res.status !== 200 || !res.data?.ok || !res.data?.id) {
      throw new Error(`cabinet.createSite(${subdomain}) failed (HTTP ${res.status}): ${this.redact(res.text.slice(0, 300))}`);
    }
    const siteId = res.data.id;
    const origin = this.target.siteOrigin(subdomain);
    if (cleanupTracker) {
      cleanupTracker.register(`retire-site:${subdomain}`, async () => {
        await this.retireSite(siteId, subdomain);
        await this.waitForSiteRetired(origin, { timeoutMs: 25_000 });
      });
    }
    await this.waitForSiteReady(origin);
    await this.establishSession(origin, { requireProjectEditor: true });
    return { id: siteId, subdomain, origin, durationMs: res.durationMs };
  }

  async waitForSiteReady(origin, { attempts = 8, delayMs = 2_500 } = {}) {
    let lastStatus = 0;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const res = await this.request(`${origin}/`, { useJar: false, timeoutMs: 35_000 });
      lastStatus = res.status;
      if (res.status === 200) return res;
      if (attempt < attempts) await sleep(delayMs);
    }
    throw new Error(`Site ${origin} did not become ready (last HTTP ${lastStatus})`);
  }

  async retireSite(id, subdomain) {
    const res = await this.callCabinet(
      'removeSite',
      { id, confirm: subdomain },
      { timeoutMs: 90_000 },
    );
    if (res.status !== 200 || !res.data?.ok) {
      throw new Error(`cabinet.removeSite(${subdomain}) failed (HTTP ${res.status}): ${this.redact(res.text.slice(0, 240))}`);
    }
    return res;
  }

  async waitForSiteRetired(origin, { timeoutMs = 20_000, intervalMs = 1_000 } = {}) {
    const deadline = performance.now() + timeoutMs;
    let lastStatus = 0;
    while (performance.now() < deadline) {
      const res = await this.request(`${origin}/`, { useJar: false, timeoutMs: 10_000 });
      lastStatus = res.status;
      if (res.status === 404) return { retired: true, status: 404 };
      await sleep(intervalMs);
    }
    return { retired: false, status: lastStatus };
  }

  async mintProgramToken({ subdomain, label, cleanupTracker = null }) {
    const start = await this.request(`${this.target.authOrigin}/account/program/start`, {
      method: 'POST',
      headers: {
        origin: this.target.authOrigin,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ label }).toString(),
    });
    if (start.status !== 302 && start.status !== 303) {
      throw new Error(`POST /account/program/start failed with HTTP ${start.status}`);
    }
    let nextUrl = new URL(start.headers.get('location') ?? '', this.target.authOrigin).toString();
    let html = '';
    for (let i = 0; i < 6; i += 1) {
      const step = await this.request(nextUrl);
      if (step.status === 200) {
        html = step.text;
        break;
      }
      if (step.status >= 300 && step.status < 400) {
        nextUrl = new URL(step.headers.get('location') ?? '', nextUrl).toString();
      } else {
        throw new Error(`GET /authorize returned HTTP ${step.status}`);
      }
    }
    const nonceMatch = /name="request"\s+value="([^"]+)"/.exec(html);
    if (!nonceMatch) throw new Error('Missing request nonce on consent page');
    const nonce = decodeHtmlEntities(nonceMatch[1]);

    const blocks = html.match(/<details\b[^>]*data-consent-project[^>]*>[\s\S]*?<\/details>/gi) ?? [];
    let ownerField = null;
    for (const block of blocks) {
      const nameMatch = /data-consent-project-name[^>]*>([^<]+)</i.exec(block);
      const pName = nameMatch ? decodeHtmlEntities(nameMatch[1]).trim().toLowerCase() : '';
      if (pName !== subdomain.toLowerCase() && !pName.includes(subdomain.toLowerCase())) continue;
      const rows = block.match(/data-test-id="identity-consent-template-row"[\s\S]*?(?=data-test-id="identity-consent-template-row"|<\/details>)/gi) ?? [];
      for (const row of rows) {
        const lblMatch = /data-consent-label[^>]*>\s*([^<]+?)\s*</i.exec(row);
        if (lblMatch && decodeHtmlEntities(lblMatch[1]).trim().toLowerCase() === 'owner') {
          const inpMatch = /name="(template\.\d+)"/i.exec(row);
          if (inpMatch) {
            ownerField = inpMatch[1];
            break;
          }
        }
      }
      if (ownerField) break;
    }
    if (!ownerField) throw new Error(`Could not find Owner checkbox for ${subdomain}`);

    const approve = await this.request(`${this.target.authOrigin}/authorize`, {
      method: 'POST',
      headers: {
        origin: this.target.authOrigin,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ request: nonce, decision: 'approve', [ownerField]: 'yes' }).toString(),
    });
    if (approve.status !== 302 && approve.status !== 303) {
      throw new Error(`POST /authorize returned HTTP ${approve.status}`);
    }
    const cbUrl = new URL(approve.headers.get('location') ?? '', this.target.authOrigin).toString();
    const cb = await this.request(cbUrl);
    if (cb.status !== 200) throw new Error(`Program callback returned HTTP ${cb.status}`);
    const preMatch = /<pre[^>]*data-test-id="identity-account-new-key"[^>]*>([\s\S]*?)<\/pre>/i.exec(cb.text);
    if (!preMatch) throw new Error('Missing identity-account-new-key JSON');
    const parsed = JSON.parse(decodeHtmlEntities(preMatch[1]));
    if (!parsed?.access_token) throw new Error('Program key missing access_token');
    this.secretsToRedact.push(parsed.access_token);
    if (cleanupTracker) {
      cleanupTracker.register(`revoke-token:${label}`, async () => {
        await this.revokeProgramToken(label);
      });
    }
    return parsed.access_token;
  }

  async revokeProgramToken(label) {
    const acct = await this.request(`${this.target.authOrigin}/account`);
    if (acct.status !== 200) return false;
    const cards = acct.text.match(/<article\b[^>]*data-test-id="identity-account-family"[^>]*>[\s\S]*?<\/article>/gi) ?? [];
    let familyId = null;
    for (const card of cards) {
      if (!card.includes('data-kind="program"') || !card.includes(label)) continue;
      const idMatch = /action="[^"]*\/account\/revoke"[\s\S]*?name="id"\s+value="([^"]+)"/i.exec(card);
      if (idMatch) {
        familyId = decodeHtmlEntities(idMatch[1]);
        break;
      }
    }
    if (!familyId) return false;
    const res = await this.request(`${this.target.authOrigin}/account/revoke`, {
      method: 'POST',
      headers: {
        origin: this.target.authOrigin,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ id: familyId }).toString(),
    });
    return res.status >= 200 && res.status < 400;
  }

  /**
   * Raw MCP JSON-RPC caller that returns HTTP status, latency, and parsed tool result without throwing on 409/5xx.
   */
  createMcpCaller(accessToken) {
    let requestId = 1;
    let sessionId = null;
    const url = `${this.target.apiOrigin}/mcp`;

    const callRaw = async (method, params = {}, { timeoutMs = 45_000 } = {}) => {
      const id = requestId++;
      const res = await this.request(url, {
        method: 'POST',
        useJar: false,
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        timeoutMs,
      });
      const nextSession = res.headers.get('mcp-session-id');
      if (nextSession) sessionId = nextSession;

      if (res.status !== 200) {
        return {
          ...res,
          parsed: null,
          isError: true,
          logicalConflict: res.status === 409,
          errorText: res.networkError || this.redact(res.text.slice(0, 300)),
        };
      }

      const trimmed = res.text.trim();
      const dataLine = trimmed.split('\n').filter((line) => line.startsWith('data:')).pop();
      let rpcBody = null;
      try {
        rpcBody = JSON.parse(dataLine ? dataLine.slice(5).trim() : trimmed);
      } catch {
        return {
          ...res,
          parsed: null,
          isError: true,
          logicalConflict: false,
          errorText: `Invalid MCP JSON: ${trimmed.slice(0, 200)}`,
        };
      }

      if (rpcBody?.error) {
        const msg = rpcBody.error.message ?? JSON.stringify(rpcBody.error);
        const isConflict = /conflict|stale|seq|revision|version/i.test(msg);
        return {
          ...res,
          parsed: rpcBody.error,
          isError: true,
          logicalConflict: isConflict,
          errorText: this.redact(msg),
        };
      }

      const contentText = (rpcBody?.result?.content ?? []).map((item) => item.text ?? '').join('\n');
      let parsed = null;
      try {
        parsed = contentText ? JSON.parse(contentText) : rpcBody?.result ?? null;
      } catch {
        parsed = { text: contentText };
      }

      const isToolError = Boolean(rpcBody?.result?.isError);
      const isConflict = isToolError && /conflict|stale|seq|revision|concurrent|out of date|mismatch/i.test(contentText);
      const isTooLarge = isToolError && /too_large|too large|exceed|limit|size|max/i.test(contentText);
      const isDbErr = isToolError && /sqlite_busy|database is locked|d1_error|unavailable|503|500|internal/i.test(contentText);
      const effectiveStatus = isConflict ? 409 : isTooLarge ? 413 : isDbErr ? 500 : res.status;

      return {
        ...res,
        status: effectiveStatus,
        httpStatus: res.status,
        parsed,
        isError: isToolError,
        logicalConflict: isConflict,
        errorText: isToolError ? this.redact(contentText.slice(0, 300)) : '',
      };
    };

    return {
      initialize: () => callRaw('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'db-stress', version: '1.0.0' },
      }),
      callTool: (name, args = {}, opts = {}) => callRaw('tools/call', { name, arguments: args }, opts),
    };
  }
}
