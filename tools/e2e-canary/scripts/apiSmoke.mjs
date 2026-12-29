#!/usr/bin/env node
/**
 * Headless Mosetta Production/Stage API & Protocol Smoke + Latency Profiler.
 *
 * Zero Playwright / zero browser dependencies — pure Node 22 `fetch()`.
 * Reuses the exact same saved 365-day owner storageState (`E2E_OWNER_STORAGE_B64` or
 * `.auth/<target>-owner.json`) to exercise:
 *   1. Public front, JWKS, and unauthenticated API guards (401/404)
 *   2. Pure HTTP SSO exchange into Cabinet (`platform.mosetta.*`)
 *   3. Cabinet server actions (`myAccount`, `createSite`, `removeSite`) & site secrets API
 *   4. Pure HTTP SSO exchange into the freshly provisioned site & every host door
 *      (`/project`, `/services`, `/scopes`, `/members`, `/invitations`, `/distributions`, `/translate`)
 *   5. Pure HTTP OAuth program key minting & revocation on `auth.mosetta.*`
 *   6. Full MCP JSON-RPC protocol (`initialize`, `tools/list`, sites/scopes/pages/blocks,
 *      prefab create+publish, page create+edit+share_preview+publish+draft discard,
 *      and media upload -> R2 PUT -> complete -> publish -> CDN GET)
 *   7. Custom palette cloud forge (`GET/POST /sources`, `POST /check`, `POST /release`)
 *
 * Profiles latency (`durationMs`, `server-timing`, `cf-ray`) for every request, enforces
 * hard timeouts/thresholds, writes `api-smoke-report.json`, and appends a Markdown table
 * to `$GITHUB_STEP_SUMMARY` when running in GitHub Actions.
 *
 * Live E2E server actions exercised:
 *   @action:platform.projects.my-account @action:platform.projects.create-site @action:platform.projects.remove-site
 *   @action:editor.mcp.endpoint @action:editor.tools.read.scopes @action:editor.tools.read.list
 *   @action:editor.tools.read.read @action:editor.tools.read.blocks
 *   @action:editor.tools.resources.prefab @action:editor.tools.resources.create-page
 *   @action:editor.tools.write.edit @action:editor.tools.write.publish @action:editor.tools.write.discard
 *   @action:editor.tools.media.place @action:editor.tools.media.finalize
 *   @action:editor.tools.media.publish @action:editor.tools.media.share
 *   @action:assistant.media.translate @action:assistant.service.install
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadCanaryEnv, requireAccount, SYNTHETIC_PNG, uniqueSubdomain } from '../lib/env.mjs';

const CANARY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPORT_PATH = path.join(CANARY_ROOT, 'api-smoke-report.json');

// ---------------------------------------------------------------------------
// Minimal RFC-6265-ish CookieJar compatible with Playwright storageState JSON
// ---------------------------------------------------------------------------
class CookieJar {
  constructor() {
    /** @type {Map<string, { name: string, value: string, domain: string, hostOnly: boolean, path: string, secure: boolean, expiresMs: number | null }>} */
    this.store = new Map();
  }

  static keyOf(domain, cookiePath, name) {
    return `${domain.toLowerCase()}|${cookiePath}|${name}`;
  }

  loadStorageState(storageState) {
    const cookies = storageState?.cookies ?? [];
    for (const c of cookies) {
      if (!c?.name || typeof c.value !== 'string' || !c.domain) continue;
      const hostOnly = !c.domain.startsWith('.');
      const domain = c.domain.replace(/^\./, '').toLowerCase();
      const cookiePath = c.path || '/';
      const expiresMs = typeof c.expires === 'number' && c.expires > 0 ? c.expires * 1000 : null;
      this.store.set(CookieJar.keyOf(domain, cookiePath, c.name), {
        name: c.name,
        value: c.value,
        domain,
        hostOnly,
        path: cookiePath,
        secure: Boolean(c.secure),
        expiresMs,
      });
    }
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

      for (let i = 1; i < parts.length; i++) {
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

      const key = CookieJar.keyOf(domain, cookiePath, name);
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

// ---------------------------------------------------------------------------
// Latency Profiler + Timed Fetch
// ---------------------------------------------------------------------------
function sanitizeUrlForReport(urlString) {
  try {
    const u = new URL(urlString);
    // Strip query parameters so preview grants / OAuth codes / secrets never appear in logs or reports.
    return `${u.origin}${u.pathname}`;
  } catch {
    return urlString.split('?')[0];
  }
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export class LatencyProfiler {
  constructor() {
    this.records = [];
    this.startedAt = new Date().toISOString();
    this.t0 = performance.now();
  }

  /**
   * Perform an HTTP request, record its timing & Cloudflare diagnostics, and enforce timeout/status rules.
   */
  async fetch(step, url, options = {}) {
    const {
      jar = null,
      method = 'GET',
      headers = {},
      body = undefined,
      redirect = 'manual',
      warnMs = 2_000,
      maxMs = 30_000,
      expectedStatus = null,
    } = options;

    const reqHeaders = new Headers(headers);
    if (jar) {
      const cookie = jar.headerFor(url);
      if (cookie) reqHeaders.set('cookie', cookie);
      if (!reqHeaders.has('sec-fetch-site') && options.sameOrigin !== false) {
        reqHeaders.set('sec-fetch-site', 'same-origin');
      }
    }

    const redact = reqHeaders.has('authorization') || step === 'api.mcp.unauth'
      || step === 'auth.e2eSignIn' || step === 'auth.program.callback';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${maxMs}ms`)), maxMs);
    const start = performance.now();
    let res;
    let text;
    try {
      res = await fetch(url, { method, headers: reqHeaders, body, redirect, signal: controller.signal });
      text = await res.text();
    } catch (err) {
      const durationMs = Math.round(performance.now() - start);
      const errorMessage = redact ? 'Request failed' : err instanceof Error ? err.message : String(err);
      this.records.push({
        step,
        ...(options.requestId ? { requestId: options.requestId } : {}),
        method,
        endpoint: sanitizeUrlForReport(url),
        status: res?.status ?? 0,
        durationMs,
        serverTiming: '',
        cfRay: '',
        warnMs,
        maxMs,
        slow: durationMs > warnMs,
        ok: false,
        error: errorMessage,
      });
      throw new Error(`[${step}] ${method} ${sanitizeUrlForReport(url)} failed after ${durationMs}ms: ${errorMessage}`);
    } finally {
      clearTimeout(timer);
    }

    const durationMs = Math.round(performance.now() - start);
    if (jar) jar.ingestResponse(url, res);

    const serverTiming = res.headers.get('server-timing') ?? '';
    const cfRay = res.headers.get('cf-ray') ?? '';
    const statusOk = expectedStatus === null
      ? res.status < 500
      : Array.isArray(expectedStatus)
        ? expectedStatus.includes(res.status)
        : res.status === expectedStatus;
    const timingOk = durationMs <= maxMs;
    const ok = statusOk && timingOk;

    const record = {
      step,
      ...(options.requestId ? { requestId: options.requestId } : {}),
      method,
      endpoint: sanitizeUrlForReport(url),
      status: res.status,
      durationMs,
      serverTiming,
      cfRay,
      warnMs,
      maxMs,
      slow: durationMs > warnMs,
      ok,
      ...(ok ? {} : { error: !statusOk ? `Unexpected HTTP ${res.status} (expected ${JSON.stringify(expectedStatus)})` : `Exceeded max latency ${maxMs}ms` }),
    };
    this.records.push(record);

    if (!statusOk) {
      throw new Error(
        `[${step}] ${method} ${sanitizeUrlForReport(url)} returned HTTP ${res.status} `
        + `(expected ${JSON.stringify(expectedStatus)}) in ${durationMs}ms (cf-ray=${cfRay || 'none'}): ${redact ? '[redacted]' : text.slice(0, 500)}`,
      );
    }
    if (!timingOk) {
      throw new Error(`[${step}] ${method} ${sanitizeUrlForReport(url)} took ${durationMs}ms > maxMs=${maxMs}ms`);
    }

    return { res, text, durationMs, cfRay, serverTiming, record };
  }

  async cabinetAction(step, url, options) {
    const { text, record } = await this.fetch(step, url, options);
    let result;
    try {
      result = JSON.parse(text);
    } catch {
      result = null;
    }
    if (result?.ok === true) return result;
    const validCode = typeof result?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(result.code);
    const code = validCode ? result.code : 'INVALID_ACTION_RESULT';
    record.ok = false;
    record.applicationCode = code;
    record.error = `Cabinet returned ${code}`;
    const attempt = record.requestId ? `, requestId=${record.requestId}` : '';
    throw new Error(`[${step}] ${record.error} (HTTP ${record.status}, cf-ray=${record.cfRay || 'none'}${attempt})`);
  }

  summary(target, passed, failureMessage = null) {
    const durations = this.records.map((r) => r.durationMs).sort((a, b) => a - b);
    const slowCalls = this.records.filter((r) => r.slow);
    const failedCalls = this.records.filter((r) => !r.ok);
    const topSlowest = [...this.records].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5);
    return {
      target,
      startedAt: this.startedAt,
      finishedAt: new Date().toISOString(),
      totalDurationMs: Math.round(performance.now() - this.t0),
      passed,
      failureMessage,
      totalCalls: this.records.length,
      failedCount: failedCalls.length,
      slowCount: slowCalls.length,
      p50Ms: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      maxMs: durations[durations.length - 1] ?? 0,
      topSlowest,
      records: this.records,
    };
  }
}

function parseJsonSafe(text, context) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`[${context}] Invalid JSON response`);
  }
}

function decodeHtmlEntities(str) {
  return str
    .replaceAll('&quot;', '"')
    .replaceAll('&#34;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

// ---------------------------------------------------------------------------
// Pure HTTP SSO bounce (host -> auth.mosetta.* [-> local dev-idp] -> host callback)
// ---------------------------------------------------------------------------
async function establishHostSession(
  profiler,
  jar,
  origin,
  authOrigin,
  label,
  { requireProjectEditor = true, idpOrigin = null, devPersona = 'owner' } = {},
) {
  if (!requireProjectEditor && jar.headerFor(origin).includes('__Host-mosetta-session=')) {
    return null;
  }
  if (requireProjectEditor) {
    const probe = await profiler.fetch(`${label}.project.probe`, `${origin}/__mosetta__/project`, {
      jar,
      expectedStatus: 200,
      warnMs: 2_000,
    });
    const initial = parseJsonSafe(probe.text, `${label}.project.probe`);
    if (initial?.signedIn?.id) return initial;
  }

  let currentUrl = `${origin}/__mosetta__/identity/start?return=${encodeURIComponent('/')}`;
  for (let hop = 1; hop <= 12; hop++) {
    const { res } = await profiler.fetch(`${label}.sso.hop${hop}`, currentUrl, {
      jar,
      redirect: 'manual',
      expectedStatus: [200, 302, 303],
      warnMs: 2_500,
    });
    if (res.status === 200) break;
    const loc = res.headers.get('location');
    if (!loc) throw new Error(`[${label}.sso] Redirect ${res.status} without Location header`);
    const nextParsed = new URL(loc, currentUrl);
    const nextOrigin = nextParsed.origin;
    if (idpOrigin && nextOrigin === idpOrigin) {
      if (!nextParsed.searchParams.has('persona')) {
        nextParsed.searchParams.set('persona', devPersona);
      }
      currentUrl = nextParsed.toString();
      continue;
    }
    if (nextOrigin !== origin && nextOrigin !== authOrigin) {
      throw new Error(
        `[${label}.sso] Redirected to external IdP (${nextOrigin}) — saved owner session expired. `
        + 'Refresh E2E_OWNER_STORAGE_B64 / .auth/<target>-owner.json.',
      );
    }
    currentUrl = nextParsed.toString();
    if (currentUrl === `${origin}/` || currentUrl.startsWith(`${origin}/?`)) {
      break;
    }
  }

  if (!requireProjectEditor) {
    if (!jar.headerFor(origin).includes('__Host-mosetta-session=')) {
      throw new Error(`[${label}.sso] Host session cookie was not set after SSO bounce`);
    }
    return null;
  }

  const after = await profiler.fetch(`${label}.project.signedIn`, `${origin}/__mosetta__/project`, {
    jar,
    expectedStatus: 200,
    warnMs: 2_000,
  });
  const described = parseJsonSafe(after.text, `${label}.project.signedIn`);
  if (!described?.signedIn?.id) {
    throw new Error(`[${label}.sso] Session still unsigned after SSO bounce: ${after.text.slice(0, 300)}`);
  }
  return described;
}

// ---------------------------------------------------------------------------
// Pure HTTP Program Token Mint & Revoke on auth.mosetta.*
// ---------------------------------------------------------------------------
async function mintProgramTokenHttp(profiler, jar, authOrigin, { subdomain, label }) {
  const start = await profiler.fetch('auth.program.start', `${authOrigin}/account/program/start`, {
    jar,
    method: 'POST',
    headers: {
      origin: authOrigin,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ label }).toString(),
    redirect: 'manual',
    expectedStatus: [302, 303],
    warnMs: 2_500,
  });

  let nextUrl = new URL(start.res.headers.get('location') ?? '', authOrigin).toString();
  let consentHtml = '';
  for (let hop = 1; hop <= 5; hop++) {
    const step = await profiler.fetch(`auth.authorize.get${hop}`, nextUrl, {
      jar,
      redirect: 'manual',
      expectedStatus: [200, 302, 303],
      warnMs: 2_500,
    });
    if (step.res.status === 200) {
      consentHtml = step.text;
      break;
    }
    nextUrl = new URL(step.res.headers.get('location') ?? '', nextUrl).toString();
  }

  const nonceMatch = /name="request"\s+value="([^"]+)"/.exec(consentHtml);
  if (!nonceMatch) {
    throw new Error(`[auth.authorize] Could not locate request nonce in consent HTML (${consentHtml.slice(0, 300)})`);
  }
  const nonce = decodeHtmlEntities(nonceMatch[1]);

  // Split <details ... data-consent-project ...>...</details> blocks and match our subdomain + Owner template.
  const detailBlocks = consentHtml.match(/<details\b[^>]*data-consent-project[^>]*>[\s\S]*?<\/details>/gi) ?? [];
  let ownerFieldName = null;
  for (const block of detailBlocks) {
    const nameMatch = /data-consent-project-name[^>]*>([^<]+)</i.exec(block);
    const projectName = nameMatch ? decodeHtmlEntities(nameMatch[1]).trim().toLowerCase() : '';
    if (projectName !== subdomain.toLowerCase() && !projectName.includes(subdomain.toLowerCase())) continue;

    // Locate the template row whose strong[data-consent-label] is "Owner".
    const rows = block.match(/data-test-id="identity-consent-template-row"[\s\S]*?(?=data-test-id="identity-consent-template-row"|<\/details>)/gi) ?? [];
    for (const row of rows) {
      const labelMatch = /data-consent-label[^>]*>\s*([^<]+?)\s*</i.exec(row);
      if (labelMatch && decodeHtmlEntities(labelMatch[1]).trim().toLowerCase() === 'owner') {
        const inputMatch = /name="(template\.\d+)"/i.exec(row);
        if (inputMatch) {
          ownerFieldName = inputMatch[1];
          break;
        }
      }
    }
    if (ownerFieldName) break;
  }
  if (!ownerFieldName) {
    throw new Error(`[auth.authorize] Could not find Owner template checkbox for project "${subdomain}" on consent page`);
  }

  const form = new URLSearchParams({
    request: nonce,
    decision: 'approve',
    [ownerFieldName]: 'yes',
  });
  const approved = await profiler.fetch('auth.authorize.approve', `${authOrigin}/authorize`, {
    jar,
    method: 'POST',
    headers: {
      origin: authOrigin,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
    redirect: 'manual',
    expectedStatus: [302, 303],
    warnMs: 2_500,
  });

  const callbackUrl = new URL(approved.res.headers.get('location') ?? '', authOrigin).toString();
  const cb = await profiler.fetch('auth.program.callback', callbackUrl, {
    jar,
    redirect: 'manual',
    expectedStatus: 200,
    warnMs: 2_500,
  });

  const preMatch = /<pre[^>]*data-test-id="identity-account-new-key"[^>]*>([\s\S]*?)<\/pre>/i.exec(cb.text);
  if (!preMatch) {
    throw new Error(`[auth.program.callback] Missing identity-account-new-key JSON in callback HTML`);
  }
  const bundle = parseJsonSafe(decodeHtmlEntities(preMatch[1]), 'auth.program.callback');
  if (!bundle?.access_token) {
    throw new Error('[auth.program.callback] Key bundle missing access_token');
  }
  return {
    accessToken: bundle.access_token,
    clientId: bundle.client_id ?? null,
    label,
  };
}

async function revokeProgramTokenHttp(profiler, jar, authOrigin, label) {
  const acct = await profiler.fetch('auth.account.list', `${authOrigin}/account`, {
    jar,
    expectedStatus: 200,
    warnMs: 2_500,
  });
  const cards = acct.text.match(/<article\b[^>]*data-test-id="identity-account-family"[^>]*>[\s\S]*?<\/article>/gi) ?? [];
  let familyId = null;
  for (const card of cards) {
    if (!card.includes('data-kind="program"')) continue;
    if (!card.includes(label)) continue;
    const idMatch = /action="\/account\/revoke"[\s\S]*?name="id"\s+value="([^"]+)"/i.exec(card);
    if (idMatch) {
      familyId = decodeHtmlEntities(idMatch[1]);
      break;
    }
  }
  if (!familyId) {
    throw new Error(`[auth.account.revoke] Could not find active program key family for label "${label}"`);
  }
  await profiler.fetch('auth.account.revoke', `${authOrigin}/account/revoke`, {
    jar,
    method: 'POST',
    headers: {
      origin: authOrigin,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ id: familyId }).toString(),
    redirect: 'manual',
    expectedStatus: [302, 303],
    warnMs: 2_500,
  });
}

// ---------------------------------------------------------------------------
// MCP JSON-RPC helper
// ---------------------------------------------------------------------------
function failMcp(record, applicationCode, rpcCode) {
  // Neither tool text nor JSON-RPC messages/data are safe to include in a report.
  record.ok = false;
  record.applicationCode = applicationCode;
  const standardCode = Number.isInteger(rpcCode) && rpcCode >= -32768 && rpcCode <= -32000;
  record.error = standardCode ? `${applicationCode} (${rpcCode})` : applicationCode;
  throw new Error(`[${record.step}] ${record.error} (HTTP ${record.status}, cf-ray=${record.cfRay || 'none'})`);
}

function readMcpReply(text, id) {
  if (text.trimStart().startsWith('{')) return JSON.parse(text);
  // One response stream can also carry progress notifications.
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5)).join('\n');
    if (!data.trim()) continue;
    const message = JSON.parse(data);
    if (message?.id === id || (message?.error && message.id == null)) return message;
  }
  return null;
}

export function createMcpClient(profiler, apiOrigin, accessToken) {
  let nextId = 1;
  const mcpUrl = `${apiOrigin}/mcp`;

  async function rpc(step, method, params = {}, opts = {}) {
    const id = nextId++;
    const { text, record } = await profiler.fetch(step, mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      expectedStatus: 200,
      warnMs: opts.warnMs ?? 3_000,
      maxMs: opts.maxMs ?? 45_000,
    });
    let parsed;
    try {
      parsed = readMcpReply(text, id);
    } catch {
      failMcp(record, 'MCP_INVALID_RESPONSE');
    }
    if (parsed?.error) failMcp(record, 'MCP_JSON_RPC_ERROR', parsed.error.code);
    if (parsed?.result?.isError) failMcp(record, 'MCP_TOOL_ERROR');
    if (parsed?.jsonrpc !== '2.0' || parsed.id !== id || parsed.result === undefined) failMcp(record, 'MCP_INVALID_RESPONSE');
    return parsed.result;
  }

  async function callTool(step, name, args = {}, opts = {}) {
    const result = await rpc(step, 'tools/call', { name, arguments: args }, opts);
    const textChunk = result?.content?.find((c) => c?.type === 'text')?.text ?? '';
    try {
      return textChunk ? JSON.parse(textChunk) : result;
    } catch {
      return { raw: textChunk, result };
    }
  }

  return { rpc, callTool };
}

// ---------------------------------------------------------------------------
// Canary custom tile sources (same probe as paletteDeploy.mjs)
// ---------------------------------------------------------------------------
function canaryProbeSources(expectedSecret) {
  return {
    'tiles/canaryProbe/canaryProbeCommon.ts': `import { ServerActionToken } from '@mosetta/server-action/core';
export interface ICanaryProbeInput { readonly expectedSecret: string; }
export interface ICanaryProbeResult { readonly ok: boolean; readonly secretMatches: boolean; readonly plainValue: string | null; }
export const probeSecretToken = new ServerActionToken<ICanaryProbeInput, ICanaryProbeResult>({ actionName: 'probeSecret' });
`,
    'tiles/canaryProbe/canaryProbe.server.ts': `import { defineServerSide, DiInject, DiServerAction, SECRETS_TOKEN, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema, ISecrets, IServerActionPayload } from '@mosetta/server-action/server';
import { probeSecretToken } from './canaryProbeCommon';
import type { ICanaryProbeInput, ICanaryProbeResult } from './canaryProbeCommon';

@DiServerAction(probeSecretToken, { description: 'API smoke probe reading project secrets', tool: true })
class ProbeSecretAction extends ServerAction<ICanaryProbeInput, ICanaryProbeResult> {
  constructor(@DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets) { super(); }
  authorize() { return true; }
  createSchema({ builder }: ICreateSchema) { return builder.object({ expectedSecret: builder.string().min(1).max(200) }).strict(); }
  async action({ input }: IServerActionPayload<ICanaryProbeInput>): Promise<ICanaryProbeResult> {
    const sealed = await this.secrets.get('CANARY_SECRET');
    const plain = await this.secrets.get('CANARY_PLAIN');
    return { ok: true, secretMatches: sealed === input.expectedSecret, plainValue: plain };
  }
}
export default defineServerSide({ services: [ProbeSecretAction] });
`,
    'tiles/canaryProbe/canaryProbe.component.tsx': `import { defineComponentSide } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/core';
import { probeSecretToken } from './canaryProbeCommon';
const EXPECTED_SECRET = ${JSON.stringify(expectedSecret)};
export default defineComponentSide({
  Component() {
    const probe = useServerAction({ token: probeSecretToken, input: { expectedSecret: EXPECTED_SECRET }, start: EServerActionStart.START_FROM_CLIENT });
    const state = probe.isSuccess() ? 'ok' : probe.isError() ? 'error' : 'loading';
    return <section data-test-id="canary-probe" data-probe-state={state}><p>{state}</p></section>;
  },
  defaultSettings() { return {}; },
});
`,
  };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------
function printAndWriteReport(summary) {
  fs.writeFileSync(REPORT_PATH, JSON.stringify(summary, null, 2));

  console.log('\n========================================================================================');
  console.log(`Mosetta Headless API Smoke & Latency Profile (${summary.target.toUpperCase()}) — ${summary.passed ? 'PASS' : 'FAIL'}`);
  console.log(`Total: ${summary.totalDurationMs}ms | Calls: ${summary.totalCalls} | Slow: ${summary.slowCount} | Failed: ${summary.failedCount}`);
  console.log(`Latency percentiles: p50=${summary.p50Ms}ms | p95=${summary.p95Ms}ms | max=${summary.maxMs}ms`);
  console.log('========================================================================================');

  const pad = (s, n) => String(s).padEnd(n).slice(0, n);
  console.log(`${pad('STEP', 36)} ${pad('METHOD', 6)} ${pad('HTTP', 4)} ${pad('MS', 7)} ${pad('FLAG', 5)} ${pad('CF-RAY', 22)} ENDPOINT`);
  console.log('-'.repeat(115));
  for (const r of summary.records) {
    const flag = !r.ok ? 'FAIL' : r.slow ? 'SLOW' : 'OK';
    console.log(
      `${pad(r.step, 36)} ${pad(r.method, 6)} ${pad(r.status, 4)} ${pad(`${r.durationMs}ms`, 7)} ${pad(flag, 5)} ${pad(r.cfRay || '-', 22)} ${r.endpoint}`,
    );
  }

  console.log('\nTop-5 slowest calls:');
  for (const r of summary.topSlowest) {
    console.log(`  - ${r.durationMs}ms  [${r.step}] ${r.method} ${r.endpoint} (HTTP ${r.status}${r.serverTiming ? `, server-timing: ${r.serverTiming}` : ''})`);
  }

  if (summary.failureMessage) {
    console.error(`\nFAILURE: ${summary.failureMessage}`);
  }
  console.log(`\nJSON report saved to: ${REPORT_PATH}`);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      `## Headless API Smoke & Latency Profile (\`${summary.target}\`) — ${summary.passed ? 'PASS' : 'FAIL'}`,
      '',
      `- **Total time:** \`${summary.totalDurationMs} ms\``,
      `- **Requests:** \`${summary.totalCalls}\` (slow: \`${summary.slowCount}\`, failed: \`${summary.failedCount}\`)`,
      `- **Percentiles:** p50 \`${summary.p50Ms} ms\` · p95 \`${summary.p95Ms} ms\` · max \`${summary.maxMs} ms\``,
      '',
      '### Top-5 Slowest Requests',
      '| Step | Method | HTTP | Latency | Warn | Endpoint |',
      '| --- | --- | --- | ---: | ---: | --- |',
      ...summary.topSlowest.map((r) => `| \`${r.step}\` | ${r.method} | ${r.status} | **${r.durationMs} ms** | ${r.warnMs} ms | \`${r.endpoint}\` |`),
      '',
      '<details><summary>All profiled requests</summary>',
      '',
      '| Step | Method | HTTP | Latency | Status | CF-Ray | Endpoint |',
      '| --- | --- | --- | ---: | --- | --- | --- |',
      ...summary.records.map((r) => `| \`${r.step}\` | ${r.method} | ${r.status} | ${r.durationMs} ms | ${!r.ok ? 'FAIL' : r.slow ? 'SLOW' : 'OK'} | \`${r.cfRay || '-'}\` | \`${r.endpoint}\` |`),
      '',
      '</details>',
      '',
    ];
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  }
}

// ---------------------------------------------------------------------------
// Main scenario
// ---------------------------------------------------------------------------
function parseTargetArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--target' && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith('--target=')) return argv[i].slice('--target='.length);
  }
  return undefined;
}

export function checkCreatedSite(accountResult, id, subdomain) {
  const project = accountResult?.account?.projects?.find((entry) => entry.id === id);
  if (!accountResult?.ok || project?.subdomain !== subdomain || project.status !== 'active') {
    throw new Error('The created site is missing or inactive in its owner’s Cabinet');
  }
}

/** A retired site can still be served by another isolate until its public project cache expires. */
export async function waitForRetiredSite(profiler, siteOrigin, {
  timeoutMs = 15_000, intervalMs = 1_000, now = () => performance.now(), wait = sleep,
} = {}) {
  const deadline = now() + timeoutMs;
  let lastRay = '';
  while (now() < deadline) {
    const response = await profiler.fetch('public.site.retired404', `${siteOrigin}/`, {
      expectedStatus: [200, 404],
      warnMs: 2_500,
      maxMs: Math.max(1, Math.ceil(deadline - now())),
    });
    if (response.res.status === 404) return;
    lastRay = response.cfRay;
    const remaining = deadline - now();
    if (remaining > 0) await wait(Math.min(intervalMs, remaining));
  }
  throw new Error(`Retired site still returned HTTP 200 after ${timeoutMs}ms (cf-ray=${lastRay || 'none'})`);
}

export function cabinetProjectsActionUrl(origin, moduleId, actionName) {
  const base = new URL(origin);
  if ((base.protocol !== 'https:' && base.protocol !== 'http:') || base.origin !== origin) {
    throw new Error('Cabinet actions require a fixed HTTP(S) origin');
  }
  const canonical = /^@mosetta\/platform@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\/projects\/server$/u;
  const opaqueSegment = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}$/u;
  if (typeof moduleId !== 'string' || moduleId !== moduleId.trim() || (!canonical.test(moduleId) && !opaqueSegment.test(moduleId))) {
    throw new Error('Invalid Cabinet projects server-action module');
  }
  if (!['myAccount', 'createSite', 'removeSite'].includes(actionName)) {
    throw new Error('Invalid Cabinet projects action');
  }
  // The host parser treats the slashes inside a canonical module ID as part of the route.
  return new URL(`/api/server-action/${moduleId}/${actionName}`, base).href;
}

async function main() {
  const targetArg = parseTargetArg(process.argv.slice(2));
  const env = loadCanaryEnv(targetArg ? { ...process.env, E2E_TARGET: targetArg } : process.env);

  const jar = new CookieJar();
  const useE2eSignIn = !env.owner.storageState && env.target !== 'prod' && env.owner.hasE2eSignIn;
  if (env.owner.storageState) {
    jar.loadStorageState(env.owner.storageState);
  } else if (useE2eSignIn) {
    console.log(`[auth] Using stage POST ${env.authOrigin}/e2e/sign-in for owner...`);
  } else if (env.target === 'local') {
    console.log('[auth] No .auth/local-owner.json found; authenticating via local dev-idp (?persona=owner)...');
  } else {
    requireAccount(env.owner, 'owner');
    throw new Error('apiSmoke requires E2E_SIGN_IN_SECRET (stage) or saved owner storageState (E2E_OWNER_STORAGE_B64)');
  }

  const profiler = new LatencyProfiler();
  const subdomain = uniqueSubdomain('e2e-api');
  const siteHost = env.siteHost(subdomain);
  const siteOrigin = env.siteOrigin(subdomain);
  const tokenLabel = `api-smoke-${subdomain}`;
  const runTag = subdomain.slice(-6);
  const secretValue = `sealed-api-${crypto.randomBytes(6).toString('hex')}`;
  const plainValue = `plain-api-${runTag}`;

  let projectsModuleId = null;
  let createdSiteId = null;
  let mintedToken = null;
  let failureMessage = null;

  try {
    // 1. Public front, JWKS, and unauthenticated API guard
    console.log(`[1/7] Checking public front, JWKS, and unauthenticated API guards (${env.target})...`);
    const front = await profiler.fetch('public.landing', `${env.frontOrigin}/`, { expectedStatus: 200, warnMs: 1_500 });
    if (!front.text.toLowerCase().includes('mosetta')) {
      throw new Error('Public landing HTML does not mention Mosetta');
    }
    await profiler.fetch('public.robots', `${env.frontOrigin}/robots.txt`, { expectedStatus: 200, warnMs: 1_500 });
    await profiler.fetch('public.sitemap', `${env.frontOrigin}/sitemap.xml`, { expectedStatus: 200, warnMs: 1_500 });
    await profiler.fetch('public.404', `${env.frontOrigin}/__api-smoke-nonexistent-${runTag}__`, { expectedStatus: 404, warnMs: 1_500 });

    const jwks = await profiler.fetch('auth.jwks', `${env.authOrigin}/.well-known/jwks.json`, { expectedStatus: 200, warnMs: 1_500 });
    const jwksJson = parseJsonSafe(jwks.text, 'auth.jwks');
    if (!Array.isArray(jwksJson?.keys) || jwksJson.keys.length === 0) {
      throw new Error('auth JWKS returned empty key set');
    }

    await profiler.fetch('api.mcp.unauth', `${env.apiOrigin}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'unauth-probe', version: '0.0.1' } } }),
      expectedStatus: 401,
      warnMs: 1_500,
    });

    // 2. Pure HTTP SSO into Cabinet + myAccount + createSite + site secrets
    console.log(`[2/7] Establishing Cabinet HTTP session & provisioning ${siteHost}...`);
    if (useE2eSignIn) {
      await profiler.fetch('auth.e2eSignIn', `${env.authOrigin}/e2e/sign-in`, {
        jar,
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.e2eSignInSecret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(env.signInBody(env.owner)),
        expectedStatus: 200,
        warnMs: 2_000,
      });
    }
    await establishHostSession(profiler, jar, env.platformOrigin, env.authOrigin, 'cabinet', {
      requireProjectEditor: false,
      idpOrigin: env.idpOrigin,
    });

    const cabActions = await profiler.fetch('cabinet.actions.describe', `${env.platformOrigin}/api/server-action/`, {
      jar,
      headers: { accept: 'application/json' },
      expectedStatus: 200,
      warnMs: 2_000,
    });
    const modules = parseJsonSafe(cabActions.text, 'cabinet.actions.describe');
    const projectsMod = (Array.isArray(modules) ? modules : modules?.modules ?? []).find(
      (m) => Array.isArray(m?.actions) && m.actions.some((a) => a === 'createSite' || a?.name === 'createSite'),
    );
    projectsModuleId = projectsMod?.module ?? projectsMod?.id ?? projectsMod?.moduleId ?? null;
    if (!projectsModuleId) {
      throw new Error(`Could not locate Cabinet projects server-action module in /api/server-action/ response: ${cabActions.text.slice(0, 400)}`);
    }

    const callCabinetAction = (step, actionName, payload, opts = {}) => {
      return profiler.cabinetAction(step, cabinetProjectsActionUrl(env.platformOrigin, projectsModuleId, actionName), {
        jar,
        method: 'POST',
        requestId: payload.requestId,
        headers: {
          origin: env.platformOrigin,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(payload),
        expectedStatus: 200,
        warnMs: opts.warnMs ?? 3_000,
        maxMs: opts.maxMs ?? 30_000,
      });
    };

    let acct = await callCabinetAction('cabinet.myAccount', 'myAccount', {}, { warnMs: 3_000 });
    if (!acct?.ok || !acct?.account) {
      throw new Error(`cabinet.myAccount failed: ${JSON.stringify(acct)}`);
    }
    if (!env.pooled && acct.account.owned >= acct.account.limit) {
      const stale = (acct.account.projects ?? []).filter((p) => /^e2e-api-/.test(p.subdomain));
      for (const old of stale) {
        console.warn(`[preflight] Retiring leftover canary site ${old.subdomain} (${old.id})...`);
        const rm = await callCabinetAction('cabinet.removeStaleSite', 'removeSite', { id: old.id, confirm: old.subdomain }, { warnMs: 15_000, maxMs: 90_000 });
        if (!rm?.ok) throw new Error(`Failed to retire leftover canary site ${old.subdomain}: ${JSON.stringify(rm)}`);
      }
      if (stale.length > 0) {
        acct = await callCabinetAction('cabinet.myAccount.afterCleanup', 'myAccount', {}, { warnMs: 2_500 });
      }
    }
    if (acct.account.owned >= acct.account.limit) {
      throw new Error(`Owner quota full (${acct.account.owned}/${acct.account.limit}) before apiSmoke started. Sites: ${(acct.account.projects ?? []).map((p) => p.subdomain).join(', ')}`);
    }

    const created = await callCabinetAction(
      'cabinet.createSite',
      'createSite',
      { requestId: crypto.randomUUID(), subdomain },
      { warnMs: 20_000, maxMs: 120_000 },
    );
    if (!created?.ok || !created?.id) {
      throw new Error(`cabinet.createSite failed: ${JSON.stringify(created)}`);
    }
    createdSiteId = created.id;
    const ownerAfterCreation = await callCabinetAction('cabinet.myAccount.afterCreation', 'myAccount', {});
    checkCreatedSite(ownerAfterCreation, createdSiteId, subdomain);
    // On stage-vps, Caddy on_demand_tls may fall back to ZeroSSL (~20-25s) on a brand-new subdomain,
    // which exceeds Node undici's default 10s connectTimeout on the first handshake.
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        await profiler.fetch('public.site.home', `${siteOrigin}/`, { expectedStatus: 200, warnMs: 3_000, maxMs: 35_000 });
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt === 4 || !/fetch failed/i.test(msg)) throw err;
        profiler.records.pop();
        await new Promise((r) => setTimeout(r, 3_000));
      }
    }

    // Secrets API via Cabinet front door
    const secretsUrl = `${env.platformOrigin}/__mosetta__/sites/${encodeURIComponent(subdomain)}/secrets`;
    const secretScope = `/${subdomain}`;
    await profiler.fetch('cabinet.secrets.putSealed', secretsUrl, {
      jar,
      method: 'PUT',
      headers: { origin: env.platformOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ scope: secretScope, name: 'CANARY_SECRET', value: secretValue, secret: true }),
      expectedStatus: 200,
      warnMs: 3_000,
    });
    await profiler.fetch('cabinet.secrets.putPlain', secretsUrl, {
      jar,
      method: 'PUT',
      headers: { origin: env.platformOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ scope: secretScope, name: 'CANARY_PLAIN', value: plainValue, secret: false }),
      expectedStatus: 200,
      warnMs: 3_000,
    });
    const secretsListed = await profiler.fetch('cabinet.secrets.list', secretsUrl, {
      jar,
      expectedStatus: 200,
      warnMs: 2_500,
    });
    if (!secretsListed.text.includes('CANARY_SECRET') || !secretsListed.text.includes('CANARY_PLAIN')) {
      throw new Error(`Secrets list missing expected entries: ${secretsListed.text.slice(0, 400)}`);
    }
    if (secretsListed.text.includes(secretValue)) {
      throw new Error('SECURITY VIOLATION: sealed secret value leaked in GET secrets response!');
    }

    // 3. Pure HTTP SSO into Canary Site + all Host Doors
    console.log(`[3/7] Establishing site HTTP session & exercising host doors on ${siteHost}...`);
    const siteProject = await establishHostSession(profiler, jar, siteOrigin, env.authOrigin, 'site', {
      idpOrigin: env.idpOrigin,
    });
    if (!siteProject?.editor) {
      throw new Error(`Owner not recognized as editor on new site ${siteHost}`);
    }

    const servicesRes = await profiler.fetch('site.services.get', `${siteOrigin}/__mosetta__/services`, {
      jar,
      expectedStatus: 200,
      warnMs: 3_000,
    });
    const servicesData = parseJsonSafe(servicesRes.text, 'site.services.get');
    if (env.target !== 'local' && !servicesRes.text.toLowerCase().includes('assistant')) {
      throw new Error(`Expected default assistant service in /__mosetta__/services: ${servicesRes.text.slice(0, 400)}`);
    }
    if (!Array.isArray(servicesData?.services) || !Array.isArray(servicesData?.defaults)) {
      throw new Error(`Invalid /__mosetta__/services payload: ${servicesRes.text.slice(0, 400)}`);
    }

    // Scopes: GET -> create -> rename
    const scopesGet = await profiler.fetch('site.scopes.get', `${siteOrigin}/__mosetta__/scopes`, {
      jar,
      expectedStatus: 200,
      warnMs: 2_000,
    });
    const scopesData = parseJsonSafe(scopesGet.text, 'site.scopes.get');
    const createdScopeRes = await profiler.fetch('site.scopes.create', `${siteOrigin}/__mosetta__/scopes`, {
      jar,
      method: 'POST',
      headers: { origin: siteOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: scopesData.revision, change: { do: 'create', fields: { title: 'API Scope', description: 'Created by API smoke' } } }),
      expectedStatus: 200,
      warnMs: 2_500,
    });
    const createdScope = parseJsonSafe(createdScopeRes.text, 'site.scopes.create')?.scope;
    if (!createdScope?.id) {
      throw new Error(`Scope create response missing scope.id: ${createdScopeRes.text.slice(0, 300)}`);
    }
    const scopesGet2 = await profiler.fetch('site.scopes.get2', `${siteOrigin}/__mosetta__/scopes`, { jar, expectedStatus: 200, warnMs: 2_000 });
    const scopesData2 = parseJsonSafe(scopesGet2.text, 'site.scopes.get2');
    await profiler.fetch('site.scopes.rename', `${siteOrigin}/__mosetta__/scopes`, {
      jar,
      method: 'POST',
      headers: { origin: siteOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({
        revision: scopesData2.revision,
        change: { do: 'update', scopeId: createdScope.id, scopeRevision: createdScope.revision, fields: { title: 'API Scope Renamed' } },
      }),
      expectedStatus: 200,
      warnMs: 2_500,
    });

    // Members / Roles + Invitations: define custom role -> create invitation -> revoke invitation -> delete custom role
    const membersGet = await profiler.fetch('site.members.get', `${siteOrigin}/__mosetta__/members`, {
      jar,
      expectedStatus: 200,
      warnMs: 2_000,
    });
    const membersData = parseJsonSafe(membersGet.text, 'site.members.get');
    const roleDefRes = await profiler.fetch('site.roles.define', `${siteOrigin}/__mosetta__/members`, {
      jar,
      method: 'POST',
      headers: { origin: siteOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({
        revision: membersData.revision,
        change: {
          do: 'define',
          role: {
            projectId: membersData.projectId,
            id: 'api-reviewer',
            title: 'API Reviewer',
            allowances: [{ permission: 'content.read', scopeId: 'common' }],
            includes: [],
          },
        },
      }),
      expectedStatus: 200,
      warnMs: 2_500,
    });
    const membersAfterDefine = parseJsonSafe(roleDefRes.text, 'site.roles.define');

    // Invitations: GET -> create (using api-reviewer role) -> revoke
    const invGet = await profiler.fetch('site.invitations.get', `${siteOrigin}/__mosetta__/invitations`, {
      jar,
      expectedStatus: 200,
      warnMs: 2_000,
    });
    const invData = parseJsonSafe(invGet.text, 'site.invitations.get');
    const invCreate = await profiler.fetch('site.invitations.create', `${siteOrigin}/__mosetta__/invitations`, {
      jar,
      method: 'POST',
      headers: { origin: siteOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ do: 'create', revision: invData.revision, roleIds: ['api-reviewer'] }),
      expectedStatus: 200,
      warnMs: 2_500,
    });
    const invCreated = parseJsonSafe(invCreate.text, 'site.invitations.create');
    if (!invCreated?.id) throw new Error(`Invitation create returned no id: ${invCreate.text.slice(0, 300)}`);
    const invGet2 = await profiler.fetch('site.invitations.get2', `${siteOrigin}/__mosetta__/invitations`, {
      jar,
      expectedStatus: 200,
      warnMs: 2_000,
    });
    const invData2 = parseJsonSafe(invGet2.text, 'site.invitations.get2');
    await profiler.fetch('site.invitations.revoke', `${siteOrigin}/__mosetta__/invitations`, {
      jar,
      method: 'POST',
      headers: { origin: siteOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ do: 'revoke', revision: invData2.revision, id: invCreated.id }),
      expectedStatus: 200,
      warnMs: 2_500,
    });

    const membersBeforeDelete = parseJsonSafe(
      (await profiler.fetch('site.members.get2', `${siteOrigin}/__mosetta__/members`, { jar, expectedStatus: 200, warnMs: 2_000 })).text,
      'site.members.get2',
    );
    await profiler.fetch('site.roles.delete', `${siteOrigin}/__mosetta__/members`, {
      jar,
      method: 'POST',
      headers: { origin: siteOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({
        revision: membersBeforeDelete.revision ?? membersAfterDefine.revision,
        change: { do: 'delete', roleId: 'api-reviewer' },
      }),
      expectedStatus: 200,
      warnMs: 2_500,
    });

    // Distributions (Tile Palettes): GET -> disable non-base -> re-enable
    const distGet = await profiler.fetch('site.palettes.get', `${siteOrigin}/__mosetta__/distributions`, {
      jar,
      expectedStatus: 200,
      warnMs: 2_500,
    });
    const distData = parseJsonSafe(distGet.text, 'site.palettes.get');
    const toggleTarget = (distData.distributions ?? []).find((d) => !d.base)?.namespace;
    if (toggleTarget) {
      await profiler.fetch('site.palettes.disable', `${siteOrigin}/__mosetta__/distributions`, {
        jar,
        method: 'PUT',
        headers: { origin: siteOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ disabled: [toggleTarget] }),
        expectedStatus: 200,
        warnMs: 2_500,
      });
      await profiler.fetch('site.palettes.enable', `${siteOrigin}/__mosetta__/distributions`, {
        jar,
        method: 'PUT',
        headers: { origin: siteOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ disabled: [] }),
        expectedStatus: 200,
        warnMs: 2_500,
      });
    }

    // Translate endpoint: prefer a connected service providing workbench.translate, else host /__mosetta__/translate
    const translateService = servicesData.services.find(
      (s) => typeof s?.brand === 'string' && typeof s?.version === 'string'
        && typeof s?.workbench?.translate === 'string' && s.workbench.translate.includes('.'),
    );
    let translateUrl = `${siteOrigin}/__mosetta__/translate`;
    if (translateService) {
      const [tile, action] = translateService.workbench.translate.split('.');
      const siteActionsRes = await profiler.fetch('site.actions.describe', `${siteOrigin}/api/server-action/`, {
        jar,
        headers: { accept: 'application/json' },
        expectedStatus: 200,
        warnMs: 2_000,
      });
      const siteActionsMap = parseJsonSafe(siteActionsRes.text, 'site.actions.describe');
      const modulesMap = (siteActionsMap && typeof siteActionsMap === 'object' && siteActionsMap.modules && typeof siteActionsMap.modules === 'object')
        ? siteActionsMap.modules
        : (siteActionsMap ?? {});
      const matchedModule = Object.entries(modulesMap).find(
        ([modId, actions]) => modId.includes(tile) && Array.isArray(actions) && actions.some((a) => (typeof a === 'string' ? a : a?.name) === action),
      )?.[0];
      const fallbackModuleId = `${translateService.brand}@${translateService.version}/${tile}/server`;
      translateUrl = `${siteOrigin}/api/server-action/${matchedModule ?? fallbackModuleId}/${action}`;
    }
    const translateRes = await profiler.fetch('site.translate', translateUrl, {
      jar,
      method: 'POST',
      headers: { origin: siteOrigin, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ from: 'en', to: 'es', items: [{ id: 'p1', text: 'Welcome to Mosetta' }] }),
      expectedStatus: env.target === 'local' ? [200, 501] : 200,
      warnMs: 5_000,
    });
    if (translateRes.res.status === 200) {
      const translated = parseJsonSafe(translateRes.text, 'site.translate');
      if (!translated?.items?.[0]?.text) {
        throw new Error(`Translate returned empty result: ${translateRes.text.slice(0, 300)}`);
      }
    }

    // 4. Pure HTTP OAuth Program Token Mint
    console.log(`[4/7] Minting project-scoped Owner program token via pure HTTP on ${env.authOrigin}...`);
    mintedToken = await mintProgramTokenHttp(profiler, jar, env.authOrigin, { subdomain, label: tokenLabel });

    // 5. Full MCP JSON-RPC Protocol + Prefabs + Pages + Share Preview + Media API
    console.log(`[5/7] Running full MCP protocol (prefabs, pages, share preview, media R2/CDN) on ${env.apiOrigin}/mcp...`);
    const mcp = createMcpClient(profiler, env.apiOrigin, mintedToken.accessToken);
    await mcp.rpc('mcp.initialize', 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'mosetta-api-smoke', version: '0.0.1' },
    });
    const toolsResult = await mcp.rpc('mcp.tools.list', 'tools/list', {});
    const toolCount = toolsResult?.tools?.length ?? 0;
    if (toolCount < 15) {
      throw new Error(`MCP tools/list returned too few tools (${toolCount})`);
    }

    const sites = await mcp.callTool('mcp.list_sites', 'list_sites', {});
    if (!JSON.stringify(sites).includes(subdomain)) {
      throw new Error(`MCP list_sites missing "${subdomain}"`);
    }
    const scopesMcp = await mcp.callTool('mcp.list_scopes', 'list_scopes', { site: subdomain });
    if (!JSON.stringify(scopesMcp).includes(createdScope.id)) {
      throw new Error(`MCP list_scopes missing "${createdScope.id}"`);
    }
    await mcp.callTool('mcp.list_pages', 'list_pages', { site: subdomain });
    const blocks = await mcp.callTool('mcp.list_blocks', 'list_blocks', { site: subdomain });
    const blockList = blocks?.blocks ?? blocks?.items ?? [];
    const headingBlock = blockList.find((b) => (typeof b?.name === 'string' && b.name === 'heading') || (typeof b?.reference === 'string' && /\/heading(?:\/component)?$/.test(b.reference)));
    if (!headingBlock?.reference) {
      throw new Error(`MCP list_blocks did not include a heading block`);
    }
    await mcp.callTool('mcp.describe_block', 'describe_block', { site: subdomain, reference: headingBlock.reference });

    // Prefab lifecycle: create -> publish
    const prefab = await mcp.callTool('mcp.prefab.create', 'create_prefab', {
      site: subdomain,
      scopeId: 'common',
      name: 'apiCard',
      children: [{ id: 'cardTitle', reference: headingBlock.reference, settings: { text: `Prefab Card ${runTag}`, level: 2 } }],
      fields: [{ node: 'cardTitle', setting: 'text', label: 'Card title' }],
    });
    if (!prefab?.draftId || !prefab?.target || !prefab?.reference) {
      throw new Error('create_prefab returned incomplete payload');
    }
    await mcp.callTool('mcp.prefab.publish', 'publish_page', {
      site: subdomain,
      name: 'apiCard',
      kind: 'prefabs',
      target: prefab.target,
      draftId: prefab.draftId,
      title: 'API Card v1',
    });

    // Page lifecycle: create -> edit_draft -> share_preview -> anonymous verify -> publish -> live verify -> create_draft -> discard_draft
    const createdPage = await mcp.callTool('mcp.page.create', 'create_page', {
      site: subdomain,
      scopeId: 'common',
      name: 'apiProbe',
      pattern: '/api-probe',
      meta: { title: `API Probe ${runTag}`, description: 'Headless API smoke page' },
      children: [
        { id: 'probeHead', reference: headingBlock.reference, settings: { text: `Initial Probe ${runTag}`, level: 1 }, children: [] },
        { id: 'probePrefab', reference: prefab.reference, settings: { fields: { cardTitle: { text: `Placed Card ${runTag}` } } }, children: [] },
      ],
    });
    if (!createdPage?.draftId || !createdPage?.target) {
      throw new Error('create_page returned incomplete payload');
    }

    const editedPage = await mcp.callTool('mcp.page.edit_draft', 'edit_draft', {
      site: subdomain,
      name: 'apiProbe',
      target: createdPage.target,
      draftId: createdPage.draftId,
      seq: createdPage.seq ?? 1,
      ops: [
        { op: 'set', node: 'probeHead', path: ['text'], value: `Edited Probe ${runTag}` },
        { op: 'meta', meta: { title: `Edited API Probe ${runTag}` } },
      ],
    });
    if ((editedPage?.seq ?? 0) < 2) {
      throw new Error('edit_draft did not increment seq');
    }

    const shared = await mcp.callTool('mcp.page.share_preview', 'share_preview', {
      site: subdomain,
      name: 'apiProbe',
      draftId: createdPage.draftId,
      hours: 1,
    });
    if (!shared?.url) throw new Error(`share_preview did not return a URL`);

    // Anonymous GET of shared preview link using a fresh empty CookieJar so the 303 preview-cookie trade works.
    const anonJar = new CookieJar();
    let previewUrl = shared.url;
    let previewRes = null;
    for (let hop = 1; hop <= 4; hop++) {
      const step = await profiler.fetch(`public.share_preview.hop${hop}`, previewUrl, {
        jar: anonJar,
        redirect: 'manual',
        expectedStatus: [200, 302, 303],
        warnMs: 3_000,
      });
      if (step.res.status === 200) {
        previewRes = step;
        break;
      }
      const loc = step.res.headers.get('location');
      if (!loc) throw new Error(`[public.share_preview] Redirect ${step.res.status} without Location`);
      previewUrl = new URL(loc, previewUrl).toString();
    }
    if (!previewRes) {
      throw new Error('Shared preview link did not resolve to HTTP 200 within 4 redirects');
    }
    if (!previewRes.text.includes(`Edited Probe ${runTag}`) || !previewRes.text.includes(`Placed Card ${runTag}`)) {
      throw new Error('Shared preview HTML missing edited heading or placed prefab text');
    }

    await mcp.callTool('mcp.page.publish', 'publish_page', {
      site: subdomain,
      name: 'apiProbe',
      target: editedPage.target ?? createdPage.target,
      draftId: createdPage.draftId,
      title: 'API Probe v1',
    });

    // Anonymous GET of published live page + sitemap check
    const liveRes = await profiler.fetch('public.page.live', `${siteOrigin}/api-probe`, {
      expectedStatus: 200,
      warnMs: 2_500,
    });
    if (!liveRes.text.includes(`Edited API Probe ${runTag}`) || !liveRes.text.includes(`Edited Probe ${runTag}`)) {
      throw new Error('Published live /api-probe HTML missing SSR title or heading text');
    }
    const siteSitemap = await profiler.fetch('public.site.sitemap', `${siteOrigin}/sitemap.xml`, {
      expectedStatus: 200,
      warnMs: 2_500,
    });
    if (!siteSitemap.text.includes(`${siteOrigin}/api-probe`)) {
      throw new Error('Site /sitemap.xml missing published /api-probe route');
    }

    // Open a follow-up draft and discard it
    const listedAfter = await mcp.callTool('mcp.page.read', 'read_page', { site: subdomain, name: 'apiProbe' });
    const draft2 = await mcp.callTool('mcp.page.create_draft', 'create_draft', {
      site: subdomain,
      name: 'apiProbe',
      target: listedAfter.target ?? createdPage.target,
    });
    await mcp.callTool('mcp.page.discard_draft', 'discard_draft', {
      site: subdomain,
      name: 'apiProbe',
      target: draft2.target ?? listedAfter.target ?? createdPage.target,
      draftId: draft2.draftId,
    });

    // Media API lifecycle via MCP + direct R2 PUT + anonymous CDN GET
    const pngSha = crypto.createHash('sha256').update(SYNTHETIC_PNG).digest('hex');
    const ticket = await mcp.callTool('mcp.media.upload_url', 'media_upload_url', {
      site: subdomain,
      scopeId: 'common',
      name: `api-smoke-${runTag}.png`,
      type: 'image/png',
      size: SYNTHETIC_PNG.byteLength,
      sha256: pngSha,
    });
    if (!ticket?.ticket || !ticket?.upload?.url) {
      throw new Error('media_upload_url returned incomplete ticket');
    }
    await profiler.fetch('media.r2.put', ticket.upload.url, {
      method: ticket.upload.method || 'PUT',
      headers: ticket.upload.headers ?? {},
      body: SYNTHETIC_PNG,
      expectedStatus: [200, 201, 204],
      warnMs: 3_000,
    });
    const savedMedia = await mcp.callTool('mcp.media.complete', 'complete_media', {
      site: subdomain,
      ticket: ticket.ticket,
    });
    const publishedMedia = await mcp.callTool('mcp.media.publish', 'publish_media', {
      site: subdomain,
      resourceId: savedMedia.resourceId,
      incarnation: savedMedia.incarnation,
    });
    if (!publishedMedia?.url) {
      throw new Error(`publish_media did not return public CDN URL`);
    }
    const cdnGet = await profiler.fetch('media.cdn.get', publishedMedia.url, {
      expectedStatus: 200,
      warnMs: 2_000,
    });
    if (!(cdnGet.res.headers.get('content-type') ?? '').startsWith('image/png')) {
      throw new Error(`Published media CDN response had unexpected content-type: ${cdnGet.res.headers.get('content-type')}`);
    }

    // 6. Custom Palette Cloud Forge API (sources -> check -> release)
    console.log(`[6/7] Running Cloud Forge palette build & release for "${subdomain}"...`);
    const paletteBase = `${env.apiOrigin}/v1/palettes/${encodeURIComponent(subdomain)}`;
    const authHeader = { authorization: `Bearer ${mintedToken.accessToken}` };
    const initialSources = await profiler.fetch('palette.sources.get', `${paletteBase}/sources`, {
      headers: authHeader,
      expectedStatus: 200,
      warnMs: 3_000,
    });
    const initSnap = parseJsonSafe(initialSources.text, 'palette.sources.get')?.snapshot ?? null;

    const writtenSources = await profiler.fetch('palette.sources.write', `${paletteBase}/sources`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ base: initSnap, write: canaryProbeSources(secretValue) }),
      expectedStatus: 200,
      warnMs: 5_000,
    });
    const writtenSnap = parseJsonSafe(writtenSources.text, 'palette.sources.write')?.snapshot;
    if (!writtenSnap) throw new Error('palette.sources.write did not return snapshot');

    const skipForge = process.argv.includes('--skip-forge')
      || (env.target === 'local' && !process.argv.includes('--with-forge'));
    if (!skipForge) {
      const checked = await profiler.fetch('palette.forge.check', `${paletteBase}/check`, {
        method: 'POST',
        headers: { ...authHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ snapshot: writtenSnap }),
        expectedStatus: 200,
        warnMs: 45_000,
        maxMs: 180_000,
      });
      if (parseJsonSafe(checked.text, 'palette.forge.check')?.ok === false) {
        throw new Error(`palette.forge.check returned ok=false: ${checked.text.slice(0, 600)}`);
      }

      const released = await profiler.fetch('palette.forge.release', `${paletteBase}/release`, {
        method: 'POST',
        headers: { ...authHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ snapshot: writtenSnap }),
        expectedStatus: 200,
        warnMs: 45_000,
        maxMs: 180_000,
      });
      if (parseJsonSafe(released.text, 'palette.forge.release')?.ok === false) {
        throw new Error(`palette.forge.release returned ok=false: ${released.text.slice(0, 600)}`);
      }
    } else {
      console.log('  (skipping palette.forge.check/release — pass --with-forge with builder profile running)');
    }
  } catch (err) {
    failureMessage = err instanceof Error ? err.message : String(err);
  } finally {
    // 7. Guaranteed cleanup: revoke program token + verify 401, retire site + verify 404
    console.log('[7/7] Cleaning up minted program token and canary site...');
    if (mintedToken) {
      try {
        await revokeProgramTokenHttp(profiler, jar, env.authOrigin, tokenLabel);
        const revokedAt = Date.now();
        // api worker caches token introspection for AUTHORIZATION_TTL_MS (10s); verify rejection across
        // all load-balanced nodes within 18s SLA (a single early 401 from one cold node must not race a
        // warm sibling node whose 10s cache has not expired yet).
        const revokeDeadline = revokedAt + 18_000;
        let rejected = false;
        let consecutive401 = 0;
        while (Date.now() < revokeDeadline) {
          const probe = await fetch(`${env.apiOrigin}/mcp`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${mintedToken.accessToken}`,
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'revoke-check', version: '0.0.1' } } }),
          });
          await probe.body?.cancel();
          if (probe.status === 401) {
            consecutive401 += 1;
            if (consecutive401 >= 2 && Date.now() - revokedAt >= 10_500) {
              rejected = true;
              break;
            }
          } else {
            consecutive401 = 0;
          }
          await new Promise((r) => setTimeout(r, 1_000));
        }
        await profiler.fetch('api.mcp.afterRevoke', `${env.apiOrigin}/mcp`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${mintedToken.accessToken}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'revoke-check', version: '0.0.1' } } }),
          expectedStatus: 401,
          warnMs: 2_000,
        });
        if (!rejected) {
          throw new Error('Revoked token was not rejected within 15s AUTHORIZATION_TTL_MS window');
        }
      } catch (cleanupErr) {
        const msg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        console.warn(`[cleanup] Program token revoke warning: ${msg}`);
        if (!failureMessage) failureMessage = `Cleanup failed: ${msg}`;
      }
    }

    if (createdSiteId && projectsModuleId) {
      try {
        await profiler.cabinetAction(
          'cabinet.removeSite',
          cabinetProjectsActionUrl(env.platformOrigin, projectsModuleId, 'removeSite'),
          {
            jar,
            method: 'POST',
            headers: { origin: env.platformOrigin, 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ id: createdSiteId, confirm: subdomain }),
            expectedStatus: 200,
            warnMs: 15_000,
            maxMs: 90_000,
          },
        );
        await waitForRetiredSite(profiler, siteOrigin);
      } catch (cleanupErr) {
        const msg = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        console.warn(`[cleanup] Site retirement warning: ${msg}`);
        if (!failureMessage) failureMessage = `Cleanup failed: ${msg}`;
      }
    }
  }

  const passed = failureMessage === null;
  const summary = profiler.summary(env.target, passed, failureMessage);
  printAndWriteReport(summary);
  if (!passed) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
