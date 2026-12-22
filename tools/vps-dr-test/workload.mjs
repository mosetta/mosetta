import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PLATFORM_DOMAIN, PROJECTS_DOMAIN, REPO_ROOT, rawHttpRequest, sha256Hex } from './stack.mjs';

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const SECOND_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M9QzwAEjDAGNzYAAIoaB/58y2YAAAAASUVORK5CYII=';

export class HranaClient {
  constructor({ sqldPort, sqldAdminPort, authToken, adminAuthToken }) {
    this.sqldPort = sqldPort;
    this.sqldAdminPort = sqldAdminPort;
    this.authToken = authToken;
    this.adminAuthToken = adminAuthToken;
  }

  async pipeline(requests, namespace) {
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${this.authToken}`,
    };
    if (namespace && namespace !== 'default') headers['x-namespace'] = namespace;
    const res = await rawHttpRequest({
      port: this.sqldPort,
      host: 'sqld',
      method: 'POST',
      path: '/v2/pipeline',
      headers,
      body: JSON.stringify({ baton: null, requests }),
    });
    assert.equal(res.status, 200, `Hrana HTTP ${res.status}: ${res.text().slice(0, 300)}`);
    const data = res.json();
    for (const item of data.results ?? []) {
      if (item.type === 'error') throw new Error(`Hrana error: ${JSON.stringify(item.error)}`);
    }
    return data;
  }

  async query(sql, params = [], namespace = 'default') {
    const args = params.map((value) => {
      if (value === null || value === undefined) return { type: 'null' };
      if (typeof value === 'number') return Number.isSafeInteger(value) ? { type: 'integer', value: String(value) } : { type: 'float', value };
      return { type: 'text', value: String(value) };
    });
    const data = await this.pipeline([
      { type: 'execute', stmt: { sql, args, want_rows: true } },
      { type: 'close' },
    ], namespace);
    const result = data.results[0]?.response?.result;
    const cols = (result?.cols ?? []).map((c, i) => c.name ?? `c${i}`);
    return (result?.rows ?? []).map((row) => {
      const out = {};
      for (let i = 0; i < cols.length; i += 1) {
        const cell = row[i];
        out[cols[i]] = !cell || cell.type === 'null' ? null
          : cell.type === 'integer' || cell.type === 'float' ? Number(cell.value) : cell.value;
      }
      return out;
    });
  }

  async provisionNamespace(namespace) {
    const res = await rawHttpRequest({
      port: this.sqldAdminPort,
      host: 'sqld',
      method: 'POST',
      path: `/v1/namespaces/${encodeURIComponent(namespace)}/create`,
      headers: {
        authorization: `Bearer ${this.adminAuthToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert(res.status === 200 || res.status === 201 || res.status === 400 || res.status === 409,
      `Namespace create ${namespace} failed: HTTP ${res.status} ${res.text().slice(0, 200)}`);
  }

  async integrityCheck(namespace) {
    const rows = await this.query('PRAGMA integrity_check', [], namespace);
    const value = rows[0] ? Object.values(rows[0])[0] : null;
    assert.equal(value, 'ok', `PRAGMA integrity_check failed for ${namespace}: ${String(value)}`);
    return value;
  }
}

export class HostClient {
  constructor(httpPort) {
    this.httpPort = httpPort;
    this.cookiesByHost = new Map();
  }

  cookieHeaderFor(host) {
    const bare = host.split(':', 1)[0].toLowerCase();
    const jar = this.cookiesByHost.get(bare);
    if (!jar) return '';
    return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  storeCookies(host, resHeaders) {
    const list = resHeaders['set-cookie'];
    if (!list) return;
    const bare = host.split(':', 1)[0].toLowerCase();
    let jar = this.cookiesByHost.get(bare);
    if (!jar) {
      jar = new Map();
      this.cookiesByHost.set(bare, jar);
    }
    for (const raw of Array.isArray(list) ? list : [list]) {
      const pair = raw.split(';', 1)[0];
      const eq = pair.indexOf('=');
      if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }

  async request({ host, method = 'GET', path = '/', headers = {}, json, body }) {
    const reqHeaders = { ...headers };
    const cookie = this.cookieHeaderFor(host);
    if (cookie && !reqHeaders.cookie) reqHeaders.cookie = cookie;
    let payload = body ?? null;
    if (json !== undefined) {
      reqHeaders['content-type'] = 'application/json';
      payload = JSON.stringify(json);
    }
    const res = await rawHttpRequest({ port: this.httpPort, host, method, path, headers: reqHeaders, body: payload });
    this.storeCookies(host, res.headers);
    return res;
  }

  async authenticateSite(siteHost) {
    let currentUrl = new URL(`https://${siteHost}/__mosetta__/identity/start?return=/`);
    for (let hop = 0; hop < 8; hop += 1) {
      const res = await this.request({
        host: currentUrl.host,
        method: 'GET',
        path: `${currentUrl.pathname}${currentUrl.search}`,
      });
      if (res.status >= 300 && res.status < 400 && res.headers.location) {
        currentUrl = new URL(res.headers.location, currentUrl);
        continue;
      }
      assert.equal(currentUrl.hostname, siteHost, `Expected identity handoff back to ${siteHost}, landed on ${currentUrl.href} (HTTP ${res.status})`);
      return;
    }
    throw new Error(`Too many redirects during identity handoff for ${siteHost}`);
  }
}

async function decryptSealedSecret(sealedValue, base64Key, projectId, scope, name) {
  const match = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(sealedValue);
  assert(match, `Unexpected sealed value format: ${sealedValue.slice(0, 24)}`);
  const rawKey = Buffer.from(base64Key.trim(), 'base64');
  assert.equal(rawKey.byteLength, 32, 'SECRETS_KEY must decode to 32 bytes');
  const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
  const iv = Buffer.from(match[1], 'base64url');
  const cipher = Buffer.from(match[2], 'base64url');
  const aad = new TextEncoder().encode(`mosetta-secret/v1\n${projectId}\n${scope}\n${name}`);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, cipher);
  return new TextDecoder().decode(plain);
}

async function resolveTileRefs() {
  const readPkgVersion = (pkg) => JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'node_modules', '@mosetta', pkg, 'package.json'), 'utf8'),
  ).version;
  const editorVer = readPkgVersion('editor');
  const uiKitVer = readPkgVersion('ui-kit-react');
  return {
    editorVer,
    pageRootRef: `@mosetta/editor@${editorVer}/page`,
    hostFallbackRef: `@mosetta/editor@${editorVer}/hostFallback`,
    headingRef: `@mosetta/ui-kit-react@${uiKitVer}/heading`,
  };
}

const SHARED_RUNTIME_VERSIONS = {
  shared: {
    react: { singleton: true },
    'react-dom': { singleton: true },
    scheduler: { singleton: true },
    '@mosetta/di': { singleton: true },
    '@mosetta/runtime': { singleton: true },
  },
};

function makePageDocument(id, title, routePath, refs, text) {
  return {
    id,
    reference: refs.pageRootRef,
    pattern: routePath,
    fallback: refs.hostFallbackRef,
    ssr: true,
    meta: { title, description: `DR page ${title}` },
    settings: { versions: SHARED_RUNTIME_VERSIONS },
    children: [
      {
        id: `${id}-heading`,
        reference: refs.headingRef,
        settings: { text, level: 1 },
        children: [],
      },
    ],
  };
}

function makePrefabDocument(id, refs, text) {
  return {
    root: {
      id: `${id}-frame`,
      reference: refs.pageRootRef,
      settings: { versions: SHARED_RUNTIME_VERSIONS },
      children: [
        {
          id,
          reference: refs.headingRef,
          settings: { text, level: 2 },
          children: [],
        },
      ],
    },
  };
}

function parseMediaRef(reference) {
  const match = /^\/__mosetta__\/media\/resource\/([^/]+)\/([^/?#]+)$/.exec(reference);
  if (!match) return null;
  return { resourceId: decodeURIComponent(match[1]), incarnation: decodeURIComponent(match[2]) };
}

async function uploadMediaFile({ client, siteHost, filename, mimeType, bytes }) {
  const uploadRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: '/__mosetta__/media/upload',
    headers: { origin: `https://${siteHost}` },
    json: {
      scopeId: 'common',
      name: filename,
      type: mimeType,
      size: bytes.byteLength,
      sha256: sha256Hex(bytes),
    },
  });
  assert.equal(uploadRes.status, 200, `media/upload failed: ${uploadRes.status} ${uploadRes.text().slice(0, 300)}`);
  const body = uploadRes.json();
  assert(body.upload?.url && body.ticket, `Unexpected media/upload reply: ${JSON.stringify(body)}`);
  const putUrl = new URL(body.upload.url);
  const putRes = await rawHttpRequest({
    port: client.httpPort,
    host: putUrl.host,
    method: body.upload.method || 'PUT',
    path: `${putUrl.pathname}${putUrl.search}`,
    headers: { ...(body.upload.headers ?? {}), 'content-type': mimeType },
    body: bytes,
  });
  assert(putRes.status >= 200 && putRes.status < 300, `Presigned S3 PUT failed: HTTP ${putRes.status} ${putRes.text().slice(0, 300)}`);

  const completeRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: '/__mosetta__/media/complete',
    headers: { origin: `https://${siteHost}` },
    json: { ticket: body.ticket },
  });
  assert.equal(completeRes.status, 200, `media/complete failed: ${completeRes.status} ${completeRes.text().slice(0, 300)}`);
  return completeRes.json();
}

export async function populateAllEntities({ client, hrana, env, bootstrapToken }) {
  const ownerEmail = 'dr-owner@mosetta.localtest';
  const authHost = `auth.${PLATFORM_DOMAIN}`;

  // 0. Claim one-time first-owner bootstrap token via real POST /bootstrap/owner (verifies bootstrap closes with 410)
  if (bootstrapToken) {
    const claimRes = await client.request({
      host: authHost,
      method: 'POST',
      path: '/bootstrap/owner',
      headers: { authorization: `Bearer ${bootstrapToken}` },
      json: { email: ownerEmail, subject: `e2e:${ownerEmail}`, oidcIssuer: env.OIDC_ISSUER },
    });
    assert.equal(claimRes.status, 200, `POST /bootstrap/owner failed: ${claimRes.status} ${claimRes.text().slice(0, 300)}`);
    const replayRes = await client.request({
      host: authHost,
      method: 'POST',
      path: '/bootstrap/owner',
      headers: { authorization: `Bearer ${bootstrapToken}` },
      json: { email: ownerEmail },
    });
    assert.equal(replayRes.status, 410, `Expected 410 BOOTSTRAP_CLOSED on replay, got ${replayRes.status}`);
  }

  // 1. Sign in via real e2e-sign-in (proves identity_sessions + COOKIE_SIGNING_KEY + IDENTITY_SIGNING_KEYS)
  const signInRes = await client.request({
    host: authHost,
    method: 'POST',
    path: '/e2e/sign-in',
    headers: { authorization: `Bearer ${env.E2E_SIGN_IN_SECRET}` },
    json: { email: ownerEmail },
  });
  assert.equal(signInRes.status, 200, `e2e/sign-in failed: ${signInRes.status} ${signInRes.text().slice(0, 300)}`);
  const signInBody = signInRes.json();
  const userId = signInBody.personId ?? signInBody.user?.id ?? signInBody.userId;
  assert(userId, `Missing userId from e2e/sign-in: ${JSON.stringify(signInBody)}`);

  // Locate seeded `landing` site and grant owner access so we drive 100% live HTTP/SSR on a real seeded site
  const landingRows = await hrana.query('SELECT id, subdomain FROM projects WHERE subdomain = ?', ['landing']);
  assert.equal(landingRows.length, 1, 'Expected seeded landing project');
  const projectId = String(landingRows[0].id);
  const siteHost = `landing.${PROJECTS_DOMAIN}`;

  await hrana.query(
    'INSERT OR IGNORE INTO grants (project_id, user_id, role_id) VALUES (?, ?, ?)',
    [projectId, userId, 'owner'],
  );

  // Enroll managed media storage binding for the site (same physical profile used by VPS project provisioning)
  const privatePrefix = `projects/${projectId}/`;
  const publicPrefix = `projects/${projectId}/`;
  const mediaEndpoint = 'https://garage:3900/';
  const privateBucket = env.S3_BUCKET_PROJECTS || 'mosetta-projects';
  const publicBucket = env.S3_BUCKET_CDN || 'mosetta-cdn';
  const publicBase = `https://cdn.${PLATFORM_DOMAIN}/${publicPrefix}`;
  const physicalFingerprint = sha256Hex(JSON.stringify([
    projectId, 'vps-s3', mediaEndpoint, privateBucket, privatePrefix, publicBucket, publicPrefix, publicBase,
  ]));
  await hrana.query(
    'INSERT OR IGNORE INTO project_media_storage_bindings '
    + '(project_id, binding_id, profile_id, physical_fingerprint, endpoint, private_bucket, private_prefix, public_bucket, public_prefix, public_base, created_at_ms) '
    + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      projectId, crypto.randomUUID(), 'vps-s3', physicalFingerprint, mediaEndpoint,
      privateBucket, privatePrefix, publicBucket, publicPrefix, publicBase, Date.now(),
    ],
  );

  // Complete real cross-domain identity handoff to acquire the site access pass cookie
  await client.authenticateSite(siteHost);

  // Confirm authenticated access to site doors
  const projRes = await client.request({ host: siteHost, method: 'GET', path: '/__mosetta__/project' });
  assert.equal(projRes.status, 200, `GET /__mosetta__/project failed: ${projRes.status} ${projRes.text().slice(0, 300)}`);

  const refs = await resolveTileRefs(hrana);

  // 2. Published page `/dr-page`
  const pageMarker = `DR-PAGE-SURVIVED-${crypto.randomBytes(4).toString('hex')}`;
  const createPageRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: '/__mosetta__/content/commands',
    headers: { origin: `https://${siteHost}` },
    json: {
      action: 'create',
      input: {
        kind: 'pages',
        name: 'drPage',
        scopeId: 'common',
        document: makePageDocument('drPage', 'DR Verification Page', '/dr-page', refs, pageMarker),
      },
    },
  });
  assert.equal(createPageRes.status, 200, `create /dr-page failed: ${createPageRes.status} ${createPageRes.text().slice(0, 300)}`);
  const createdPage = createPageRes.json();
  assert.equal(createdPage.ok, true, `create /dr-page refused: ${JSON.stringify(createdPage)}`);

  const publishPageRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: '/__mosetta__/content/commands',
    headers: { origin: `https://${siteHost}` },
    json: {
      action: 'publish',
      input: { target: createdPage.target, draftId: createdPage.draftId, title: 'DR publish' },
    },
  });
  assert.equal(publishPageRes.status, 200, `publish /dr-page failed: ${publishPageRes.status} ${publishPageRes.text().slice(0, 300)}`);
  const publishedPage = publishPageRes.json();
  assert.equal(publishedPage.ok, true, `publish /dr-page refused: ${JSON.stringify(publishedPage)}`);

  const ssrRes = await client.request({ host: siteHost, method: 'GET', path: '/dr-page' });
  assert.equal(ssrRes.status, 200, `SSR GET /dr-page failed: ${ssrRes.status} ${ssrRes.text().slice(0, 300)}`);
  const ssrHtml = ssrRes.text();
  assert(ssrHtml.includes(pageMarker), 'Published SSR HTML does not contain page marker');

  // 3. Unpublished draft `/dr-draft`
  const draftMarker = `DR-DRAFT-UNPUBLISHED-${crypto.randomBytes(4).toString('hex')}`;
  const createDraftRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: '/__mosetta__/content/commands',
    headers: { origin: `https://${siteHost}` },
    json: {
      action: 'create',
      input: {
        kind: 'pages',
        name: 'drDraft',
        scopeId: 'common',
        document: makePageDocument('drDraft', 'DR Draft Page', '/dr-draft', refs, draftMarker),
      },
    },
  });
  assert.equal(createDraftRes.status, 200, `create /dr-draft failed: ${createDraftRes.status} ${createDraftRes.text().slice(0, 300)}`);
  const createdDraft = createDraftRes.json();
  assert.equal(createdDraft.ok, true, `create /dr-draft refused: ${JSON.stringify(createdDraft)}`);
  const draftPublicProbe = await client.request({ host: siteHost, method: 'GET', path: '/dr-draft' });
  assert.equal(draftPublicProbe.status, 404, 'Unpublished draft should return 404 publicly');

  // 4. Published prefab `dr-banner`
  const prefabMarker = `DR-PREFAB-BANNER-${crypto.randomBytes(4).toString('hex')}`;
  const createPrefabRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: '/__mosetta__/content/commands',
    headers: { origin: `https://${siteHost}` },
    json: {
      action: 'create',
      input: {
        kind: 'prefabs',
        type: 'unit',
        name: 'drBanner',
        scopeId: 'common',
        document: makePrefabDocument('drBanner', refs, prefabMarker),
      },
    },
  });
  assert.equal(createPrefabRes.status, 200, `create prefab failed: ${createPrefabRes.status} ${createPrefabRes.text().slice(0, 300)}`);
  const createdPrefab = createPrefabRes.json();
  assert.equal(createdPrefab.ok, true, `create prefab refused: ${JSON.stringify(createdPrefab)}`);
  const publishPrefabRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: '/__mosetta__/content/commands',
    headers: { origin: `https://${siteHost}` },
    json: {
      action: 'publish',
      input: { target: createdPrefab.target, draftId: createdPrefab.draftId, title: 'DR prefab publish' },
    },
  });
  assert.equal(publishPrefabRes.status, 200, `publish prefab failed: ${publishPrefabRes.status} ${publishPrefabRes.text().slice(0, 300)}`);

  // 5. Private + Public Media
  const privateBytes = Buffer.from(TINY_PNG_BASE64, 'base64');
  const privateMedia = await uploadMediaFile({
    client, siteHost, filename: 'dr-private.png', mimeType: 'image/png', bytes: privateBytes,
  });
  const privateMediaPath = privateMedia.reference ?? privateMedia.media?.reference;
  assert(privateMediaPath, `Missing private media reference: ${JSON.stringify(privateMedia)}`);
  const privateReadRes = await client.request({
    host: siteHost,
    method: 'GET',
    path: privateMediaPath,
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(privateReadRes.status, 200, `GET private media failed: ${privateReadRes.status} ${privateReadRes.text().slice(0, 300)}`);
  const privateMediaSha256 = sha256Hex(privateReadRes.body);
  assert.equal(privateMediaSha256, sha256Hex(privateBytes), 'Private media bytes mismatch before backup');

  const publicBytes = Buffer.from(SECOND_PNG_BASE64, 'base64');
  const publicMedia = await uploadMediaFile({
    client, siteHost, filename: 'dr-public.png', mimeType: 'image/png', bytes: publicBytes,
  });
  const publicMediaRef = publicMedia.reference ?? publicMedia.media?.reference;
  const publicMediaTarget = parseMediaRef(publicMediaRef);
  assert(publicMediaTarget, `Invalid public media reference: ${publicMediaRef}`);
  const publishMediaRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: '/__mosetta__/media/publish',
    headers: { origin: `https://${siteHost}` },
    json: publicMediaTarget,
  });
  assert.equal(publishMediaRes.status, 200, `media/publish failed: ${publishMediaRes.status} ${publishMediaRes.text().slice(0, 300)}`);
  const publishedMedia = publishMediaRes.json();
  const publicUrl = new URL(publishedMedia.publicUrl ?? publishedMedia.url);
  const publicReadRes = await rawHttpRequest({
    port: client.httpPort,
    host: publicUrl.host,
    method: 'GET',
    path: `${publicUrl.pathname}${publicUrl.search}`,
  });
  assert.equal(publicReadRes.status, 200, `GET public CDN media failed: ${publicReadRes.status}`);
  const publicMediaSha256 = sha256Hex(publicReadRes.body);
  assert.equal(publicMediaSha256, sha256Hex(publicBytes), 'Public media bytes mismatch before backup');

  // 6. Sealed Secret + Plain Setting
  const secretPlaintext = `dr-sealed-secret-${crypto.randomBytes(8).toString('hex')}`;
  const settingPlaintext = 'dr-setting-active-v1';
  for (const body of [
    { scope: '/', name: 'DR_API_TOKEN', value: secretPlaintext, secret: true },
    { scope: '/', name: 'DR_PUBLIC_FLAG', value: settingPlaintext, secret: false },
  ]) {
    const res = await client.request({
      host: siteHost,
      method: 'PUT',
      path: '/__mosetta__/secrets',
      headers: { origin: `https://${siteHost}` },
      json: body,
    });
    assert.equal(res.status, 200, `PUT /__mosetta__/secrets (${body.name}) failed: ${res.status} ${res.text().slice(0, 300)}`);
  }

  // 7. Custom Scope + Custom Role
  const scopesBefore = (await client.request({
    host: siteHost, method: 'GET', path: '/__mosetta__/scopes', headers: { 'sec-fetch-site': 'same-origin' },
  })).json();
  const createScopeRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: '/__mosetta__/scopes',
    headers: { origin: `https://${siteHost}` },
    json: {
      revision: scopesBefore.revision,
      change: { do: 'create', fields: { title: 'Editorial DR', description: 'Disaster recovery verification scope' } },
    },
  });
  assert.equal(createScopeRes.status, 200, `create scope failed: ${createScopeRes.status} ${createScopeRes.text().slice(0, 300)}`);
  const createdScope = createScopeRes.json().scope;
  assert(createdScope?.id, `Missing created scope id: ${createScopeRes.text()}`);

  const membersBefore = (await client.request({
    host: siteHost, method: 'GET', path: '/__mosetta__/members', headers: { 'sec-fetch-site': 'same-origin' },
  })).json();
  const createRoleRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: '/__mosetta__/members',
    headers: { origin: `https://${siteHost}` },
    json: {
      revision: membersBefore.revision,
      change: {
        do: 'define',
        role: {
          projectId,
          id: 'dr-reviewer',
          title: 'DR Reviewer',
          allowances: [{ permission: 'content.read', scopeId: createdScope.id }],
          includes: [],
        },
      },
    },
  });
  assert.equal(createRoleRes.status, 200, `create role failed: ${createRoleRes.status} ${createRoleRes.text().slice(0, 300)}`);

  // 8. Memory Notes (via live workerd server action @mosetta/editor/memory)
  const memoryText = `# DR Memory Baseline\nSurvives total VPS destruction (${pageMarker}).`;
  const memoryActionBase = `/api/server-action/@mosetta/editor@${refs.editorVer}/memory/server`;
  const createNotesRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: `${memoryActionBase}/createNotes`,
    headers: { origin: `https://${siteHost}`, 'sec-fetch-site': 'same-origin' },
    json: { scopeId: 'common', text: memoryText },
  });
  assert.equal(createNotesRes.status, 200, `createNotes failed: ${createNotesRes.status} ${createNotesRes.text().slice(0, 300)}`);
  const createdNotes = createNotesRes.json();
  const createdNotesPayload = createdNotes.data ?? createdNotes;
  assert.equal(createdNotesPayload.ok, true, `createNotes refused: ${JSON.stringify(createdNotes)}`);

  // 9. Tenant app-* SQLite namespace rows
  const appNamespace = `app-${projectId}`;
  await hrana.provisionNamespace(appNamespace);
  await hrana.query(
    'CREATE TABLE IF NOT EXISTS dr_items (id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, payload TEXT NOT NULL)',
    [],
    appNamespace,
  );
  const appRowsExpected = [
    { id: 1, slug: 'alpha', payload: `alpha-${pageMarker}` },
    { id: 2, slug: 'beta', payload: `beta-${draftMarker}` },
    { id: 3, slug: 'gamma', payload: `gamma-${prefabMarker}` },
  ];
  for (const row of appRowsExpected) {
    await hrana.query('INSERT INTO dr_items (id, slug, payload) VALUES (?, ?, ?)', [row.id, row.slug, row.payload], appNamespace);
  }

  return {
    projectId,
    siteHost,
    refs,
    pageMarker,
    ssrHtml,
    ssrHtmlSha256: sha256Hex(ssrHtml),
    draftResourceId: createdDraft.target.resourceId,
    draftId: createdDraft.draftId,
    draftMarker,
    prefabResourceId: createdPrefab.target.resourceId,
    prefabMarker,
    privateMediaPath,
    privateMediaSha256,
    publicMediaUrl: publicUrl.toString(),
    publicMediaSha256,
    secretPlaintext,
    settingPlaintext,
    scopeId: createdScope.id,
    scopeTitle: 'Editorial DR',
    roleId: 'dr-reviewer',
    memoryText,
    appNamespace,
    appRowsExpected,
  };
}

export async function verifyRestoredState({ client, hrana, baseline, restoredEnv }) {
  const { siteHost, projectId } = baseline;

  // 0. Verify pre-disaster session family was revoked by recovery dump (security invariant) and re-sign-in works with recovered keys
  const staleCheck = await client.request({
    host: siteHost, method: 'GET', path: '/__mosetta__/secrets', headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(staleCheck.status, 401, `Expected pre-disaster session to be revoked (401), got HTTP ${staleCheck.status}`);

  const freshClient = new HostClient(client.httpPort);
  const reSignIn = await freshClient.request({
    host: `auth.${PLATFORM_DOMAIN}`,
    method: 'POST',
    path: '/e2e/sign-in',
    headers: { authorization: `Bearer ${restoredEnv.E2E_SIGN_IN_SECRET}` },
    json: { email: 'dr-owner@mosetta.localtest' },
  });
  assert.equal(reSignIn.status, 200, `Post-restore re-sign-in failed: HTTP ${reSignIn.status} ${reSignIn.text().slice(0, 300)}`);
  await freshClient.authenticateSite(siteHost);
  client = freshClient;

  // 1. Published page SSR HTML matches 1-to-1
  const ssrRes = await client.request({ host: siteHost, method: 'GET', path: '/dr-page' });
  assert.equal(ssrRes.status, 200, `Post-restore SSR /dr-page failed: HTTP ${ssrRes.status}`);
  const restoredHtml = ssrRes.text();
  assert(restoredHtml.includes(baseline.pageMarker), 'Restored SSR HTML missing page marker');
  assert.equal(sha256Hex(restoredHtml), baseline.ssrHtmlSha256, 'Restored SSR HTML differs from pre-disaster baseline');

  // 2. Unpublished draft stays 404 publicly & exists in DB/drafts with exact marker
  const draftPublic = await client.request({ host: siteHost, method: 'GET', path: '/dr-draft' });
  assert.equal(draftPublic.status, 404, 'Restored unpublished draft must remain 404 publicly');
  const draftRows = await hrana.query(
    'SELECT draft_id, resource_id, seq FROM project_content_drafts WHERE project_id = ? AND draft_id = ?',
    [projectId, baseline.draftId],
  );
  assert.equal(draftRows.length, 1, 'Restored unpublished draft row missing from project_content_drafts');
  assert.equal(draftRows[0].resource_id, baseline.draftResourceId, 'Restored draft resource_id mismatch');
  assert.equal(draftRows[0].seq, 1, 'Restored draft seq mismatch');

  // 3. Published prefab intact (exact doc & marker)
  const prefabsRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: '/__mosetta__/content/commands',
    headers: { origin: `https://${siteHost}`, 'sec-fetch-site': 'same-origin' },
    json: { action: 'publishedPrefabs', input: { names: ['drBanner'] } },
  });
  assert.equal(prefabsRes.status, 200, `publishedPrefabs failed after restore: HTTP ${prefabsRes.status} ${prefabsRes.text().slice(0, 200)}`);
  assert(prefabsRes.text().includes(baseline.prefabMarker), 'Restored publishedPrefabs missing drBanner marker');

  // 4. Private & Public Media exact SHA-256
  const privRes = await client.request({
    host: siteHost,
    method: 'GET',
    path: baseline.privateMediaPath,
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(privRes.status, 200, `Post-restore private media failed: HTTP ${privRes.status} ${privRes.text().slice(0, 300)}`);
  assert.equal(sha256Hex(privRes.body), baseline.privateMediaSha256, 'Restored private media SHA-256 mismatch');

  const pubUrl = new URL(baseline.publicMediaUrl);
  const pubRes = await rawHttpRequest({
    port: client.httpPort,
    host: pubUrl.host,
    method: 'GET',
    path: `${pubUrl.pathname}${pubUrl.search}`,
  });
  assert.equal(pubRes.status, 200, `Post-restore public CDN media failed: HTTP ${pubRes.status}`);
  assert.equal(sha256Hex(pubRes.body), baseline.publicMediaSha256, 'Restored public media SHA-256 mismatch');

  // 5. Sealed secret + setting intact & decryptable with restored SECRETS_KEY
  const secretsRes = await client.request({
    host: siteHost, method: 'GET', path: '/__mosetta__/secrets', headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(secretsRes.status, 200, `GET /__mosetta__/secrets failed after restore: HTTP ${secretsRes.status}`);
  const secretsList = secretsRes.json().secrets ?? [];
  const apiTokenView = secretsList.find((s) => s.scope === '/' && s.name === 'DR_API_TOKEN');
  const flagView = secretsList.find((s) => s.scope === '/' && s.name === 'DR_PUBLIC_FLAG');
  assert(apiTokenView?.secret === true, 'Restored sealed secret DR_API_TOKEN missing');
  assert.equal(flagView?.value, baseline.settingPlaintext, 'Restored plain setting DR_PUBLIC_FLAG mismatch');

  const secretRows = await hrana.query(
    'SELECT value FROM project_secrets WHERE project_id = ? AND scope = ? AND name = ?',
    [projectId, '/', 'DR_API_TOKEN'],
  );
  assert.equal(secretRows.length, 1, 'Sealed secret row missing in project_secrets');
  const decrypted = await decryptSealedSecret(
    String(secretRows[0].value),
    restoredEnv.SECRETS_KEY,
    projectId,
    '/',
    'DR_API_TOKEN',
  );
  assert.equal(decrypted, baseline.secretPlaintext, 'Decrypted sealed secret does not match original plaintext');

  // 6. Custom scope & custom role intact
  const scopesRes = await client.request({
    host: siteHost, method: 'GET', path: '/__mosetta__/scopes', headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(scopesRes.status, 200, `GET /__mosetta__/scopes failed: HTTP ${scopesRes.status}`);
  const restoredScope = (scopesRes.json().scopes ?? []).find((s) => s.id === baseline.scopeId);
  assert.equal(restoredScope?.title, baseline.scopeTitle, 'Restored custom scope missing or modified');

  const membersRes = await client.request({
    host: siteHost, method: 'GET', path: '/__mosetta__/members', headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(membersRes.status, 200, `GET /__mosetta__/members failed: HTTP ${membersRes.status}`);
  const restoredRole = (membersRes.json().roles ?? []).find((r) => r.id === baseline.roleId);
  assert.equal(restoredRole?.title, 'DR Reviewer', 'Restored custom role missing');

  // 7. Memory notes intact (via live workerd server action @mosetta/editor/memory)
  const memoryActionBase = `/api/server-action/@mosetta/editor@${baseline.refs.editorVer}/memory/server`;
  const memoryRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: `${memoryActionBase}/readNotes`,
    headers: { origin: `https://${siteHost}`, 'sec-fetch-site': 'same-origin' },
    json: {},
  });
  assert.equal(memoryRes.status, 200, `readNotes failed after restore: HTTP ${memoryRes.status} ${memoryRes.text().slice(0, 300)}`);
  const memoryPayload = memoryRes.json();
  const restoredNotes = memoryPayload.data?.notes ?? memoryPayload.notes;
  assert.equal(restoredNotes?.text, baseline.memoryText, `Restored Memory notes text mismatch: ${JSON.stringify(memoryPayload)}`);

  // 8. app-* SQLite namespace rows & PRAGMA integrity_check across namespaces
  const appRows = await hrana.query('SELECT id, slug, payload FROM dr_items ORDER BY id', [], baseline.appNamespace);
  assert.deepEqual(appRows, baseline.appRowsExpected, 'Restored app-* DB rows mismatch');
  await hrana.integrityCheck('default');
  await hrana.integrityCheck(baseline.appNamespace);

  // 9. Post-restore writes work (create & publish a new page + save a new draft)
  const postMarker = `POST-RESTORE-WRITE-${crypto.randomBytes(4).toString('hex')}`;
  const postPageRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: '/__mosetta__/content/commands',
    headers: { origin: `https://${siteHost}` },
    json: {
      action: 'create',
      input: {
        kind: 'pages',
        name: 'postRestorePage',
        scopeId: 'common',
        document: makePageDocument('postRestorePage', 'Post Restore Page', '/post-restore-page', baseline.refs, postMarker),
      },
    },
  });
  assert.equal(postPageRes.status, 200, `Post-restore create page failed: HTTP ${postPageRes.status} ${postPageRes.text().slice(0, 300)}`);
  const postPage = postPageRes.json();
  assert.equal(postPage.ok, true, `Post-restore create page refused: ${JSON.stringify(postPage)}`);
  const postPubRes = await client.request({
    host: siteHost,
    method: 'POST',
    path: '/__mosetta__/content/commands',
    headers: { origin: `https://${siteHost}` },
    json: { action: 'publish', input: { target: postPage.target, draftId: postPage.draftId, title: 'Post-restore publish' } },
  });
  assert.equal(postPubRes.status, 200, `Post-restore publish failed: HTTP ${postPubRes.status}`);
  const postSsr = await client.request({ host: siteHost, method: 'GET', path: '/post-restore-page' });
  assert.equal(postSsr.status, 200, `Post-restore SSR /post-restore-page failed: HTTP ${postSsr.status}`);
  assert(postSsr.text().includes(postMarker), 'Post-restore published page SSR missing marker');

  return {
    staleSessionRevoked: true,
    ssrMatched: true,
    draftPreserved: true,
    prefabPreserved: true,
    privateMediaSha256Matched: true,
    publicMediaSha256Matched: true,
    secretDecrypted: true,
    scopeAndRolePreserved: true,
    memoryPreserved: true,
    appDbRowsCount: appRows.length,
    integrityCheckOk: ['default', baseline.appNamespace],
    postRestoreWriteOk: true,
  };
}
