import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveTargetConfig } from '../../db-stress/lib/safety.mjs';
import { StageClient } from '../../db-stress/lib/stageClient.mjs';
import { stagePool } from '../../e2e-canary/lib/stagePool.mjs';

const stage = resolveTargetConfig('stage-vps');
const code = 'https://code.mosetta.link';

// Restrict even redirects followed manually by the SSO client to this lease's origins.
function transport(origin) {
  const allowed = new Set([stage.authOrigin, stage.platformOrigin, stage.apiOrigin, code, origin]);
  return (url, init) => {
    const target = new URL(url);
    if (!allowed.has(target.origin) || target.protocol !== 'https:' || target.username || target.password) {
      throw new Error('Rejected a request outside the performance fixture');
    }
    return fetch(target, { ...init, redirect: init.redirect === 'error' ? 'error' : 'manual' });
  };
}

class FixtureIdentityError extends Error {}

async function signIn(client, lease, expectedOwner) {
  const response = await client.request(stage.authOrigin + '/e2e/sign-in', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + client.e2eSecret, 'content-type': 'application/json' },
    body: JSON.stringify({ lease, role: 'owner' }),
  });
  if (response.status !== 200) throw new Error('Owner sign-in failed (HTTP ' + response.status + ')');
  const session = JSON.parse(response.text);
  // Session expiry is in epoch seconds, bounded by the lease's remaining lifetime.
  if (session?.ok !== true || !session.personId || !Number.isSafeInteger(session.expiresAt)
    || session.expiresAt * 1000 <= Date.now()) throw new Error('Invalid pooled owner session');
  await client.establishSession(stage.platformOrigin);
  await client.discoverCabinetModule();
  const account = await client.myAccount();
  if (account.id !== session.personId || (expectedOwner ? account.id !== expectedOwner : account.owned !== 0 || !account.limit)) {
    throw new FixtureIdentityError('Expected an unused pooled owner');
  }
  return { owner: account.id, sessionExpiresAt: session.expiresAt * 1000 };
}

async function editorRelease(client) {
  let lastStatus = 0;
  for (const catalogPath of ['/projects/editor/index.json', '/projects/platform/index.json']) {
    const response = await client.request(code + catalogPath, { useJar: false });
    lastStatus = response.status;
    if (response.status !== 200) continue;
    const version = JSON.parse(response.text).palettes?.['@mosetta/editor']?.latest;
    if (typeof version === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) {
      return { editorVersion: version, catalogUrl: code + catalogPath };
    }
  }
  if (lastStatus !== 200) throw new Error('Platform index unavailable (HTTP ' + lastStatus + ')');
  throw new Error('Missing editor release in the platform catalog');
}

function measured({ status, serverTiming, text, durationMs }, valid) {
  return { status, serverTiming, httpMs: [durationMs], workerBusy: status === 503 && text.includes('Worker capacity unavailable'), ok: status === 200 && valid };
}

function operations(client, origin, editorVersion) {
  const listUrl = origin + '/api/server-action/@mosetta/editor@' + editorVersion + '/content/server/listPages';
  return {
    async list() {
      const result = await client.request(listUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', origin },
        body: JSON.stringify({ kind: 'pages' }),
        timeoutMs: 10_000,
      });
      let data;
      try {
        data = JSON.parse(result.text);
      } catch {
        return measured(result, false);
      }
      const pages = data?.pages;
      const valid = Array.isArray(pages) && pages.some(p => p?.name === 'catalog')
        && new Set(pages.map(p => p?.name)).size === pages.length;
      return measured(result, valid);
    },
    async workbench() {
      const result = await client.request(origin + '/workbench', {
        headers: { accept: 'text/html' },
        timeoutMs: 10_000,
      });
      return measured(result, result.text.includes('id="pageContent"')
        && result.text.includes('@mosetta/editor@' + editorVersion + '/')
        && result.text.includes('workbench'));
    },
  };
}

async function retire(client, subdomain, site, lease, owner) {
  // Never release a successful response based on an HTTP status alone. A missing
  // create or delete response may already have committed on the primary.
  let expectedId = site?.id;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (attempt) {
        await sleep(2000 * attempt);
        await signIn(client, lease, owner);
      }
      const account = await client.myAccount();
      if (account.id !== owner) throw new FixtureIdentityError('Fixture owner changed');
      const project = account.projects.find(p => p.subdomain === subdomain);
      // Pin the first recovered id even when createSite lost its reply.
      expectedId ??= project?.id;
      if (project && (!expectedId || project.id !== expectedId)) throw new FixtureIdentityError('Fixture identity changed');
      if (project && project.status !== 'deleting') await client.retireSite(project.id, subdomain);
      const after = await client.myAccount();
      if (after.id !== owner) throw new FixtureIdentityError('Fixture owner changed');
      if (after.owned !== 0 || after.projects.some(p => p.subdomain === subdomain || p.id === expectedId)) {
        throw new Error('Project still present in owner account');
      }
      const check = await client.waitForSiteRetired(stage.siteOrigin(subdomain));
      if (!check.retired) throw new Error('Site retirement unconfirmed (HTTP ' + check.status + ')');
      return;
    } catch (error) {
      if (error instanceof FixtureIdentityError || attempt === 3) throw error;
    }
  }
}

async function revoke(client, label, token) {
  if (!await client.revokeProgramToken(label)) throw new Error('Program token revocation failed');
  // Wait out the host's 10 s authorization cache before requiring rejection.
  await sleep(10_500);
  const check = await client.createMcpCaller(token).initialize();
  if (check.status !== 401) throw new Error('Revoked program token not rejected (HTTP ' + check.status + ')');
}

/** One isolated owner/editor lease and one temporary site, cleaned up in reverse order. */
export async function createProject({ secret, marker, cleanup }) {
  if (typeof marker !== 'string' || !/^[A-J]$/.test(marker) || typeof cleanup?.register !== 'function') {
    throw new Error('Expected a project marker from A to J and a cleanup tracker');
  }
  const subdomain = 'stress-perf-' + marker.toLowerCase() + '-' + randomBytes(5).toString('hex');
  const origin = stage.siteOrigin(subdomain);
  const pool = stagePool('stage-vps', secret);
  const lease = await pool.acquire();
  cleanup.register('release-pair-' + marker, () => pool.release(lease));

  const client = new StageClient({ targetConfig: stage, e2eSecret: secret, fetchImpl: transport(origin) });
  client.secretsToRedact.push(lease);
  const { sessionExpiresAt, owner } = await signIn(client, lease);
  const { editorVersion, catalogUrl } = await editorRelease(client);
  let site;
  cleanup.register('retire-' + subdomain, () => retire(client, subdomain, site, lease, owner));
  site = await client.createSite(subdomain);
  const account = await client.myAccount();
  if (account.id !== owner || !account.projects.some(p => p.id === site.id && p.subdomain === subdomain && p.status === 'active')) {
    throw new Error('Created site missing from owner account');
  }
  const label = 'perf-' + subdomain;
  const token = await client.mintProgramToken({ subdomain, label });
  cleanup.register('revoke-' + marker, () => revoke(client, label, token));
  return { client, site, token, origin, editorVersion, catalogUrl, sessionExpiresAt, ...operations(client, origin, editorVersion) };
}
