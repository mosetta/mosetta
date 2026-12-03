// Pure-Node.js multi-site host + Root identity + cross-site services E2E harness.
// Zero `workerd`, zero `cloudflare:workers`, zero `DurableObject`, zero `WorkerEntrypoint`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { exportJWK, generateKeyPair } from 'jose';
import {
  AccessKeyRepository,
  AccessPassPolicy,
  AccessPassVerifier,
  CurrentIdentity,
  CurrentProjectAccess,
  IdentityAuthorizationCodes,
  IdentityAuthorizationRequests,
  IdentityAuthorizationService,
  IdentityCodeExchange,
  IdentityDelegation,
  IdentityError,
  IdentityOAuthClients,
  IdentityOAuthHttp,
  IdentityProgramTokens,
  IdentitySecrets,
  IdentityService,
  IdentitySessionManager,
  MemoryIdentityAuthorizationRequests,
  MemoryIdentityCodes,
  MemoryIdentityOAuthClients,
  ProjectCataloguePolicy,
} from '../../../identity/src/identity.ts';
import {
  PROJECT_MEMORY_MIGRATIONS,
  REGISTRY_MIGRATIONS,
  SqlIdentitySessions,
  SqlProjectResourceCatalogues,
  SqlRegistry,
  SqlRootSourcePolicies,
  rootSourcePinId,
} from '../../../tenancy/src/tenancy.ts';
import {
  CONTENT_COMMAND_PATH,
  MANIFEST_PATH,
  PROJECT_MEMORY_PATH,
  createContentSchemas,
  parseSiteManifest,
  rootsEntryOf,
} from '../../../content/src/content.ts';
import { SITE_ICON_COMMAND_PATH } from '../../../content/src/siteIconMutations.ts';
import {
  MaterializedProjectAuthorization,
  RootSourcePolicies,
  captureResourceRead,
  issuePreview,
  openPreview,
  portablePersonalMemoryFetch,
  portableProjectMemoryController,
  previewFetch,
  resourceReadFetch,
  rootContentController,
  rootSiteIconController,
} from '../../../host-platform/src/authorities.ts';
import {
  hostContentThrough,
  hostPreviewOf,
  hostProjectMemoryThrough,
  hostSiteIconThrough,
} from '../../../host-platform/src/bridges.ts';
import {
  HOST_PROJECT,
  callerOutboundRequest,
  edgeCache,
  hostExecutionOf,
  personalAttachmentOf,
  personalAuthorityFetch,
  serveHost,
} from '../../../host-platform/src/host.ts';
import {
  handleHostCallerOutbound,
  hostContentSourcePolicyOf,
  portableHostConfigOf,
  serveStandaloneHost,
} from '../../../host-platform/src/wiring/hostWiring.ts';
import { ProjectPermissionCatalogues } from '../../../host-platform/src/permissions/projectPermissions.ts';
import { cookieValues } from '../../../host-platform/src/tokens/tokens.ts';
import {
  IdentityHostAccess,
  IdentityReplies,
  hostResourceMetadata,
  identityConsumerOf,
  isHostResourceMetadata,
} from '../../../auth-service/src/consumerEntry.ts';
import { IdentityAuthorizeHttp } from '../../../auth-service/src/auth-service.ts';
import { MediaPublicationGuard } from '../../../media/src/media.ts';
import {
  GuardedServiceInstallations,
  RootServiceTechnical,
  SERVICE_IO_INTERNAL_MIGRATIONS,
  SERVICE_TECHNICAL_INTERNAL_MIGRATIONS,
  serviceCallFor,
  serviceCallbackFetch,
  serviceInvocationFetch,
  serviceManagementOf,
} from '../../../services/src/services.ts';
import { SealedServiceConnections } from '../../../services/src/protocolEntry.ts';
import { AccessPolicy } from '../../../server-action/src/access/access.ts';
import { BROWSER_SESSION_COOKIE } from '../../../server-action/src/core/core.ts';
import { databaseOf, serverSchemaBuilder } from '../../../server-action/src/server/server.ts';
import { FactoryGate } from '../../../server/src/FactoryGate.ts';
import { sriOf } from '../../../server/src/factory/shared.ts';
import { artifactKeyOf } from '../../../build/src/moduleName.mjs';
import { SqlSecrets } from '../../../server/src/secrets/sqlSecrets.ts';
import { createStoreCapability } from '../../../server/src/storeGrant.ts';
import { ConnectorHandle, StoreCapabilityCore, tileHostOf } from '../../../stores/src/stores.ts';
import { NodeWorkerLoader } from '../../../dev-runtime/src/isolateLoader.ts';
import { DEFAULT_ALLOWED_NODE_BUILTINS } from '../../../dev-runtime/src/limits.ts';
import { NodeProjectDatabase } from '../../../dev-runtime/src/nodeSqlStorage.ts';
import { freePort } from './freePort.mjs';
import { readThreeTierCatalogFromDir } from '../helpers/threeTierFixture.mjs';

function managedFixture(site) {
  if (!site.fixture) return { pins: { content: [], personal: [] }, seeds: [] };
  if (site.fixture.pins) {
    return {
      pins: {
        content: [...(site.fixture.pins.content ?? [])],
        personal: [...(site.fixture.pins.personal ?? [])],
      },
      seeds: site.fixture.seeds ?? [],
    };
  }
  const privateProvider = site.providers.find((one) => one.store === 'private-code' && (one.source ?? 'host') === 'host');
  if (!privateProvider || privateProvider.connector.transport !== 's3') {
    throw new Error('The managed fixture needs its explicit private S3 code source');
  }
  const connector = privateProvider.connector;
  const urlFor = (key) => connector.endpoint + connector.bucket + '/' + (connector.prefix ?? '').concat(key).split('/').map(encodeURIComponent).join('/');
  const fixtureRoot = site.fixture.root;
  if (!fixtureRoot) throw new Error('The managed fixture requires fixture.root');
  const entries = readThreeTierCatalogFromDir(path.join(fixtureRoot, 'dist/private'));
  const pins = { content: [], personal: [] };
  for (const entry of entries) {
    const ref = entry.reference;
    if (
      ref?.type !== 'server'
      || !(ref.namespace === '@mosetta/editor' && ['content', 'memory', 'mcp'].includes(ref.name ?? '')
        || ref.namespace === '@mosetta/assistant' && ref.name === 'assistant')
    ) {
      continue;
    }
    if (typeof entry.integrity !== 'string' || !/^sha256-[A-Za-z0-9+/]{43}=$/.test(entry.integrity)) {
      throw new Error('The fixture release is missing an exact monolith SRI');
    }
    const key = artifactKeyOf(entry.id);
    const pin = { moduleId: entry.id, path: key, integrity: entry.integrity, sourceUrl: urlFor(key) };
    pins.content.push(pin);
    if (ref.namespace === '@mosetta/editor' && ref.name === 'memory') pins.personal.push(pin);
  }
  const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
  const seeds = (site.fixture.contentSeeds ?? []).map((name) => {
    const [kind, resourceName, extra] = name.split('/');
    if ((kind !== 'pages' && kind !== 'prefabs') || !/^[a-z][A-Za-z0-9]*$/.test(resourceName ?? '') || extra !== undefined) {
      throw new Error('Unknown approved fixture resource');
    }
    const resourceRoot = path.join(fixtureRoot, kind, resourceName);
    const meta = JSON.parse(fs.readFileSync(path.join(resourceRoot, kind === 'pages' ? 'page.json' : 'prefab.json'), 'utf8'));
    if (meta.scopeId !== 'common' || meta.accessVersion !== 1) {
      throw new Error('Fixture seed ownership must be explicit Common/version1');
    }
    const objects = [];
    if (Number.isInteger(meta.live) && meta.live >= 1) {
      const liveDoc = JSON.parse(fs.readFileSync(path.join(resourceRoot, 'versions', `${meta.live}.json`), 'utf8'));
      const canonical = JSON.stringify(liveDoc);
      const sha = hash(Buffer.from(canonical, 'utf8'));
      objects.push({
        key: `blobs/${sha}.json`,
        sha256: sha,
        rev: meta.live,
        pattern: kind === 'pages' && typeof liveDoc.pattern === 'string' ? liveDoc.pattern : null,
      });
    }
    return {
      kind,
      name: resourceName,
      scopeId: meta.scopeId,
      accessVersion: meta.accessVersion,
      live: Number.isInteger(meta.live) ? meta.live : null,
      locked: meta.locked === true,
      ...(meta.type === 'page' || meta.type === 'unit' ? { type: meta.type } : {}),
      ...(meta.endpoint === 'handler' || meta.endpoint === 'action' ? { endpoint: meta.endpoint } : {}),
      resourceId: 'fixture-' + hash(site.projectId + ':' + name).slice(0, 32),
      incarnation: 'fixture-' + hash(JSON.stringify(objects)).slice(0, 32),
      objects,
    };
  });
  return { pins, seeds };
}

async function readIncomingBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const merged = Buffer.concat(chunks);
  return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
}

async function toWebRequest(req, defaultHost, signal) {
  const hostHeader = req.headers.host ?? defaultHost;
  const url = `http://${hostHeader}${req.url ?? '/'}`;
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const one of value) headers.append(name, one);
    } else {
      headers.set(name, value);
    }
  }
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    return new Request(url, { method, headers, signal });
  }
  const body = await readIncomingBody(req);
  const payload = body.byteLength > 0 ? new Uint8Array(body) : undefined;
  return new Request(url, { method, headers, body: payload, signal });
}

function waitDrainOrClose(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      res.off('error', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
    res.once('error', done);
  });
}

async function writeWebResponse(response, res, shutdownSignal) {
  if (res.destroyed || res.writableEnded) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  res.statusCode = response.status;
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [];
  for (const [key, value] of response.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie') continue;
    res.setHeader(key, value);
  }
  if (setCookies.length > 0) {
    res.setHeader('set-cookie', setCookies);
  }

  if (!response.body) {
    res.end();
    return;
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    res.flushHeaders();
  }

  const reader = response.body.getReader();
  const cancelReader = () => {
    void reader.cancel().catch(() => undefined);
  };
  res.once('close', cancelReader);
  shutdownSignal.addEventListener('abort', cancelReader, { once: true });

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || res.destroyed || res.writableEnded || shutdownSignal.aborted) break;
      if (value && value.byteLength > 0) {
        const ok = res.write(value);
        if (!ok) await waitDrainOrClose(res);
      }
    }
  } catch {
    // Client disconnected or stream aborted during shutdown.
  } finally {
    res.off('close', cancelReader);
    shutdownSignal.removeEventListener('abort', cancelReader);
    await reader.cancel().catch(() => undefined);
    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  }
}

async function listenHttpServer(port, shutdownSignal, handle) {
  const server = http.createServer((req, res) => {
    const reqAbort = new AbortController();
    const onDisconnect = () => {
      if (!res.writableEnded) reqAbort.abort();
    };
    const onShutdown = () => reqAbort.abort();
    req.on('aborted', onDisconnect);
    res.on('close', onDisconnect);
    shutdownSignal.addEventListener('abort', onShutdown, { once: true });

    const cleanup = () => {
      req.off('aborted', onDisconnect);
      res.off('close', onDisconnect);
      shutdownSignal.removeEventListener('abort', onShutdown);
    };

    void (async () => {
      try {
        const webReq = await toWebRequest(req, `127.0.0.1:${port}`, reqAbort.signal);
        const response = await handle(webReq);
        await writeWebResponse(response, res, shutdownSignal);
      } catch (error) {
        if (!res.headersSent && !res.destroyed) {
          res.statusCode = 500;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.end(error instanceof Error ? error.message : 'Internal Server Error');
        } else if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
      } finally {
        cleanup();
      }
    })();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}

const sourceKeyOf = (project) => ProjectCataloguePolicy.hash(JSON.stringify(['fixture-service-source-v1', project.id, project.providers]));

const requestOf = (pathname, pass, body) => new Request('https://fixture-private.invalid' + pathname, {
  method: 'POST',
  body,
  headers: { 'content-type': 'application/json', ...(pass ? { authorization: 'Bearer ' + pass } : {}) },
});

async function authorityReply(run) {
  try {
    const response = await run();
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const response = IdentityHostAccess.failure(error);
    return { status: response.status, body: await response.json() };
  }
}

/**
 * Starts a pure-Node multi-site host + Root identity + services test cluster over `node:http`,
 * `NodeProjectDatabase` (`node:sqlite`), and `NodeWorkerLoader` (`node:worker_threads`).
 */
export async function startNodeIdentityHosts({ sites, people, shared = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-node-identity-hosts-'));
  const databaseDir = path.join(dir, 'database');
  fs.mkdirSync(databaseDir, { recursive: true });

  const shutdownController = new AbortController();
  const servers = [];
  const loaders = [];
  const databases = [];

  const cleanupAll = async () => {
    shutdownController.abort();
    await Promise.all(servers.map((server) => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    })));
    await Promise.all(loaders.map((loader) => loader.dispose().catch(() => undefined)));
    for (const db of databases) {
      try { db.close(); } catch { /* ignore */ }
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  try {
    const rootPort = await freePort();
    const rootOrigin = `http://127.0.0.1:${rootPort}`;
    const audience = 'mosetta:host-e2e';
    const previewKey = crypto.randomBytes(32).toString('base64');

    // Rewrite loopback private-code S3 endpoints to synthetic HTTPS aliases so PersonalMemoryReleases
    // evaluates them in strict release mode (never localhost development mode), matching identityHosts.mjs.
    const aliasMap = new Map();
    const codeOrigins = new Map();
    const preConfigured = [];

    for (const site of sites) {
      const port = site.port ?? await freePort();
      const providers = JSON.parse(site.text.PROVIDERS);
      for (const provider of providers) {
        if (provider.store !== 'private-code' || provider.connector.transport !== 's3') continue;
        const endpoint = new URL(provider.connector.endpoint);
        if (!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) continue;
        let alias = codeOrigins.get(endpoint.origin);
        if (!alias) {
          alias = `https://fixture-code-${codeOrigins.size}.test`;
          codeOrigins.set(endpoint.origin, alias);
          aliasMap.set(alias, endpoint.origin);
        }
        provider.connector.endpoint = alias + endpoint.pathname;
      }
      preConfigured.push({
        ...site,
        text: { ...site.text, PROVIDERS: JSON.stringify(providers) },
        port,
        origin: `http://127.0.0.1:${port}`,
        providers,
      });
    }

    const managed = preConfigured.map(managedFixture);
    const configured = preConfigured.map((site, index) => ({
      ...site,
      contentSeeds: managed[index].seeds,
    }));

    const pins = {
      content: managed.flatMap((one) => one.pins.content),
      personal: managed.flatMap((one) => one.pins.personal),
    };
    const release = {
      deploymentId: 'fixture-' + crypto.createHash('sha256').update(JSON.stringify(pins)).digest('hex'),
      pins,
    };

    const realFetch = fetch.bind(globalThis);
    const aliasFetch = (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      const target = aliasMap.get(url.origin);
      if (!target) return realFetch(req);
      const local = new URL(target);
      url.protocol = local.protocol;
      url.host = local.host;
      return realFetch(new Request(url, req));
    };

    // Pure-Node SQLite databases (primary registry, per-project app DB, per-project internal DB).
    const primaryRpc = new NodeProjectDatabase(databaseDir, { fileName: 'primary.sqlite' });
    databases.push(primaryRpc);
    const primaryDb = databaseOf(primaryRpc);

    const appDbs = new Map();
    const internalDbs = new Map();
    const appDbOf = (projectId) => {
      let db = appDbs.get(projectId);
      if (!db) {
        db = new NodeProjectDatabase(databaseDir, { fileName: `app-${projectId}.sqlite` });
        appDbs.set(projectId, db);
        databases.push(db);
      }
      return db;
    };
    const internalDbOf = (projectId) => {
      let db = internalDbs.get(projectId);
      if (!db) {
        db = new NodeProjectDatabase(databaseDir, { fileName: `internal-${projectId}.sqlite` });
        internalDbs.set(projectId, db);
        databases.push(db);
      }
      return db;
    };

    // ---- Bootstrap primary registry, internal DBs, root source pins, and content seeds ----
    await primaryRpc.migrate(REGISTRY_MIGRATIONS);
    const registry = new SqlRegistry(primaryDb);
    const catalogues = new SqlProjectResourceCatalogues(primaryDb);
    const seededPeople = new Map();
    for (const login of people) {
      const existing = await primaryDb.prepare('SELECT user_id FROM identities WHERE issuer=? AND subject=?')
        .bind('github', login).first();
      const person = existing
        ? await registry.user({ id: existing.user_id })
        : await new SqlRegistry(primaryDb, { newId: () => login }).signIn({ issuer: 'github', subject: login, login });
      if (!person || person.id !== 'u_' + login.replace(/-/g, '')) {
        throw new Error('Unexpected configured fixture person');
      }
      if (!existing) await registry.setProjectLimit(person, 20);
      seededPeople.set(login, person);
    }

    const sourceKeys = new Map();
    for (const site of configured) {
      const owner = seededPeople.get(site.owner);
      if (!owner) throw new Error(`Unknown fixture owner: ${site.owner}`);
      let actual = await registry.byId(site.projectId);
      if (!actual) {
        const made = await new SqlRegistry(primaryDb, { newId: () => site.projectId }).create({
          subdomain: 'fixture-' + site.name,
          namespace: site.namespace ?? site.name,
          owner,
          status: 'active',
        });
        if (!made.ok) throw new Error('Could not create the configured fixture project');
        actual = await registry.byId(site.projectId);
      }
      const state = await registry.roleState(site.projectId);
      if (
        !actual
        || actual.namespace !== (site.namespace ?? site.name)
        || actual.status !== 'active'
        || actual.ready !== true
        || !state?.members.some((member) => member.userId === owner.id && member.roleId === 'owner')
      ) {
        throw new Error('The retained fixture project differs from its operator configuration');
      }
      const palette = await registry.ensureOwnPalette(site.projectId);
      if (!palette || palette.projectId !== site.projectId) {
        throw new Error('Could not bind the actual fixture palette');
      }
      const source = await catalogues.source(site.projectId);
      const sourceKey = await sourceKeyOf({ id: site.projectId, providers: site.providers });
      sourceKeys.set(site.projectId, sourceKey);
      if (source.sourceKey === null) {
        if (!(await catalogues.bindSource(site.projectId, source.sourceGeneration, sourceKey))) {
          throw new Error('Could not bind the actual fixture source');
        }
      } else if (source.sourceKey !== sourceKey) {
        throw new Error('The retained fixture source differs from its operator configuration');
      }
      await internalDbOf(site.projectId).migrate([
        ...SERVICE_IO_INTERNAL_MIGRATIONS,
        ...SERVICE_TECHNICAL_INTERNAL_MIGRATIONS,
        ...PROJECT_MEMORY_MIGRATIONS,
      ]);
    }

    await primaryDb.prepare('CREATE TABLE IF NOT EXISTS fixture_managed_seed_receipts(id TEXT PRIMARY KEY,manifest_digest TEXT NOT NULL)').run();
    const existingDeployment = await primaryDb.prepare('SELECT deployment_id FROM root_source_deployments WHERE deployment_id=?')
      .bind(release.deploymentId).first();
    if (!existingDeployment) {
      await primaryDb.prepare('INSERT INTO root_source_deployments(deployment_id,revision,enabled) VALUES(?,1,1)')
        .bind(release.deploymentId).run();
    }
    for (const slot of ['content', 'personal']) {
      for (const pin of release.pins[slot] ?? []) {
        const id = await rootSourcePinId(pin);
        const held = await primaryDb.prepare('SELECT pin_id FROM root_source_pins WHERE deployment_id=? AND slot=? AND pin_id=?')
          .bind(release.deploymentId, slot, id).first();
        if (held) continue;
        const located = configured
          .flatMap((project) => project.providers
            .filter((provider) => provider.store === 'private-code' && tileHostOf(provider) === (pin.provider ?? 'host'))
            .map((provider) => new ConnectorHandle(provider, aliasFetch)))
          .find((reader) => reader.urlFor(pin.path) === pin.sourceUrl);
        if (!located) throw new IdentityError('FORBIDDEN');
        const response = await located.get(pin.path);
        if (!response.ok || await sriOf(await response.text()) !== pin.integrity) {
          throw new IdentityError('FORBIDDEN');
        }
        await primaryDb.prepare('INSERT INTO root_source_pins(deployment_id,slot,pin_id,module_id,path,provider,integrity,source_url,enabled) VALUES(?,?,?,?,?,?,?,?,1)')
          .bind(release.deploymentId, slot, id, pin.moduleId, pin.path, pin.provider ?? null, pin.integrity, pin.sourceUrl).run();
      }
    }

    for (const site of configured) {
      const seeds = site.contentSeeds;
      if (!seeds.length) continue;
      const provider = site.providers.find((one) => one.store === 'content');
      if (!provider) throw new IdentityError('FORBIDDEN');
      const raw = new StoreCapabilityCore({ provider, mode: 'read' }, aliasFetch);
      const manifestRes = await raw.get(MANIFEST_PATH);
      if (!manifestRes.ok) throw new IdentityError('FORBIDDEN');
      const manifest = parseSiteManifest(await manifestRes.json());
      if (!manifest) throw new IdentityError('FORBIDDEN');
      const pendingEntities = [];
      const pendingReceipts = [];
      for (const seed of seeds) {
        const id = site.projectId + ':' + seed.kind + '/' + seed.name;
        const digest = await ProjectCataloguePolicy.hash(JSON.stringify(seed));
        const receipt = await primaryDb.prepare('SELECT manifest_digest FROM fixture_managed_seed_receipts WHERE id=?')
          .bind(id).first();
        if (receipt) {
          if (receipt.manifest_digest !== digest) throw new IdentityError('FORBIDDEN');
          continue;
        }
        if (!seed.objects.length || seed.scopeId !== 'common' || seed.accessVersion !== 1) {
          throw new IdentityError('FORBIDDEN');
        }
        const versions = [];
        for (const object of seed.objects) {
          const expected = seed.kind === 'pages'
            ? manifest.routes.find((route) => route.name === seed.name && route.rev === object.rev && route.blob === object.key)
            : (manifest.prefabs[seed.name]?.rev === object.rev && manifest.prefabs[seed.name]?.blob === object.key
              ? manifest.prefabs[seed.name]
              : null);
          if (!expected) throw new IdentityError('FORBIDDEN');
          const response = await raw.get(object.key);
          const body = response.ok ? await response.text() : null;
          if (body === null || await ProjectCataloguePolicy.hash(body) !== object.sha256) {
            throw new IdentityError('FORBIDDEN');
          }
          const doc = JSON.parse(body);
          versions.push({
            rev: object.rev ?? 1,
            status: 'published',
            blobKey: object.key,
            blobSha256: object.sha256,
            pattern: object.pattern ?? null,
            rootsEntry: rootsEntryOf(seed.kind, doc),
          });
        }
        pendingEntities.push({
          resourceId: seed.resourceId,
          incarnation: seed.incarnation,
          kind: seed.kind,
          name: seed.name,
          scopeId: seed.scopeId,
          liveRev: seed.live ?? 1,
          locked: seed.locked ?? false,
          type: seed.type ?? null,
          endpoint: seed.endpoint ?? null,
          versions,
        });
        pendingReceipts.push({ id, digest });
      }
      if (!pendingEntities.length) continue;
      const nowMs = Date.now();
      await primaryDb.batch([
        primaryDb.prepare(
          'INSERT INTO project_content_heads (project_id, revision, generation, config_json, icon_tag, icon_type, synced_revision, manifest_etag, updated_at_ms) '
          + 'VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?) '
          + 'ON CONFLICT(project_id) DO UPDATE SET revision = excluded.revision, generation = excluded.generation, config_json = excluded.config_json, '
          + 'icon_tag = excluded.icon_tag, icon_type = excluded.icon_type, synced_revision = excluded.synced_revision, updated_at_ms = excluded.updated_at_ms',
        ).bind(
          site.projectId,
          manifest.revision,
          manifest.generation,
          JSON.stringify(manifest.config),
          manifest.icon?.tag ?? null,
          manifest.icon?.type ?? null,
          manifest.revision,
          nowMs,
        ),
        ...pendingEntities.flatMap((entity) => [
          primaryDb.prepare(
            'INSERT INTO resource_ownership (project_id, resource_id, kind, lookup_key, incarnation, scope_id, access_version, state) '
            + 'VALUES (?, ?, ?, ?, ?, ?, 1, \'live\')',
          ).bind(site.projectId, entity.resourceId, entity.kind, `${entity.kind}/${entity.name}`, entity.incarnation, entity.scopeId),
          primaryDb.prepare(
            'INSERT INTO project_content_entities (project_id, resource_id, kind, name, live_rev, next_rev, locked, type, endpoint, names_json, deleted) '
            + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)',
          ).bind(
            site.projectId,
            entity.resourceId,
            entity.kind,
            entity.name,
            entity.liveRev ?? 1,
            (entity.liveRev ?? 1) + 1,
            entity.locked ? 1 : 0,
            entity.type ?? null,
            entity.endpoint ?? null,
          ),
          ...(entity.versions ?? []).map((version) => primaryDb.prepare(
            'INSERT INTO project_content_versions (project_id, resource_id, rev, status, blob_key, blob_sha256, pattern, roots_entry_json, created_at_ms) '
            + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          ).bind(
            site.projectId,
            entity.resourceId,
            version.rev,
            version.status,
            version.blobKey,
            version.blobSha256,
            version.pattern ?? null,
            version.rootsEntry ? JSON.stringify(version.rootsEntry) : null,
            nowMs,
          )),
        ]),
        ...pendingReceipts.map(({ id, digest }) => primaryDb.prepare('INSERT INTO fixture_managed_seed_receipts(id,manifest_digest) VALUES(?,?)').bind(id, digest)),
      ]);
    }

    // ---- Root Identity Runtime ----
    const personOf = async (login) => {
      if (!people.includes(login)) return null;
      const found = await primaryDb.prepare('SELECT user_id FROM identities WHERE issuer=? AND subject=?')
        .bind('github', login).first();
      return found ? registry.user({ id: found.user_id }) : null;
    };

    const providersFor = (project) => {
      const site = configured.find((one) => one.projectId === project.id);
      if (!site) throw new IdentityError('FORBIDDEN');
      const served = new Set(project.servedPalettes ?? []);
      const extra = (project.palettes ?? []).flatMap((brand) => {
        const publisher = configured.find((one) => (one.namespace ?? one.name) === brand || one.name === brand);
        if (!publisher) return [];
        return publisher.providers
          .filter((entry) => entry.store === 'public-code' || (!served.has(brand) && entry.store === 'private-code'))
          .map((entry) => ({ ...entry, source: brand }));
      });
      return [...site.providers, ...extra];
    };

    const staticProvidersFor = (project) => {
      const site = configured.find((one) => one.projectId === project.id);
      if (!site) throw new IdentityError('FORBIDDEN');
      return site.providers;
    };

    const assertProject = (projectId) => {
      if (!configured.some((one) => one.projectId === projectId)) throw new IdentityError('FORBIDDEN');
    };

    const permissions = new ProjectPermissionCatalogues(aliasFetch, Date.now, 0);
    const policy = new AccessPassPolicy({ issuer: rootOrigin, audience });
    const keys = new AccessKeyRepository(
      { keys: [{ ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'host-e2e' }] },
      'host-e2e',
    );
    const sessions = new SqlIdentitySessions(primaryDb);
    const manager = new IdentitySessionManager(policy, keys, sessions);
    const verifier = new AccessPassVerifier(policy, keys);
    const currentIdentity = new CurrentIdentity(sessions, sessions);
    const accessSource = {
      read: async (personId, projectId, fresh) => {
        const sourceKey = sourceKeys.get(projectId);
        if (!sourceKey) throw new IdentityError('FORBIDDEN');
        return new MaterializedProjectAuthorization(catalogues, registry, sourceKey, providersFor, permissions).read(personId, projectId, fresh);
      },
    };
    const currentAccess = new CurrentProjectAccess(sessions, sessions, accessSource, Date.now, 0);
    const identityService = new IdentityService(keys, verifier, currentIdentity, currentAccess, manager, {
      person: (id) => registry.user({ id }),
    });
    const delegation = new IdentityDelegation(policy, keys, verifier, currentIdentity, currentAccess, accessSource, sessions);
    const codes = new IdentityAuthorizationCodes(new MemoryIdentityCodes());
    const exchange = new IdentityCodeExchange(codes, sessions, manager);
    const oauthClients = new IdentityOAuthClients(new MemoryIdentityOAuthClients());
    const programs = new IdentityProgramTokens(oauthClients, exchange, sessions, manager);
    const oauth = new IdentityOAuthHttp(rootOrigin, oauthClients, programs);
    const requests = new IdentityAuthorizationRequests(new MemoryIdentityAuthorizationRequests());
    const authorization = new IdentityAuthorizationService(verifier, currentIdentity, requests, oauthClients, codes, currentAccess, {
      templates: async (personId, resource) => {
        const templates = [];
        for (const project of configured.filter((one) => !resource || new URL(resource).origin === one.origin)) {
          const snapshot = await accessSource.read(personId, project.projectId, true);
          const may = new AccessPolicy(project.projectId, snapshot.scopeIds).snapshot(snapshot, snapshot.operations);
          if (may.length) {
            templates.push({ id: 'fixture:' + project.projectId, name: 'Current project access', projectId: project.projectId, projectName: project.name, may });
          }
        }
        return templates;
      },
      browser: (origin, projectId) => Promise.resolve(
        configured.some((one) => one.origin === origin && (projectId === undefined || one.projectId === projectId)),
      ),
    });

    const browsers = new Map();
    const browserAccess = async (origin, cookie) => {
      const browser = browsers.get(cookie);
      if (!browser?.tokens || browser.origin !== origin) throw new IdentityError('INVALID_PASS');
      if (browser.tokens.expiresAt * 1000 <= Date.now()) {
        browser.tokens = await manager.refresh(browser.tokens.refreshToken);
      }
      await identityService.profile(browser.tokens.accessToken);
      return browser.tokens.accessToken;
    };

    const consent = new IdentityAuthorizeHttp(rootOrigin, {
      access: async (request) => {
        for (const cookie of cookieValues(request, BROWSER_SESSION_COOKIE)) {
          try {
            return await browserAccess(rootOrigin, cookie);
          } catch (error) {
            if (!(error instanceof IdentityError) || error.code !== 'INVALID_PASS') throw error;
          }
        }
        return null;
      },
    }, authorization);

    // Direct in-process IIdentityServiceBinding (zero WorkerEntrypoint / RPC hops).
    const identityAuthority = {
      publicKeys: () => IdentityReplies.capture(async () => identityService.jwks()),
      current: (token, projectId, fresh) => IdentityReplies.capture(() => identityService.current(token, projectId, { fresh })),
      profile: (token) => IdentityReplies.capture(() => identityService.profile(token)),
      delegate: (token, selection) => IdentityReplies.capture(() => delegation.issue(token, selection)),
      browserAccess: (origin, cookie) => IdentityReplies.capture(() => browserAccess(origin, cookie)),
      refresh: (token) => IdentityReplies.capture(() => manager.refresh(token)),
      redeemBrowser: (input) => IdentityReplies.capture(() => exchange.browser(input)),
      prepareBrowser: (input) => IdentityReplies.capture(async () => {
        const cookie = IdentitySecrets.random();
        const verifierSecret = IdentitySecrets.random();
        const state = IdentitySecrets.random();
        const prepared = await authorization.browserRequest({
          origin: input.origin,
          projectId: input.projectId,
          challenge: await IdentityAuthorizationCodes.challenge(verifierSecret),
          state,
        });
        browsers.set(cookie, { origin: input.origin, pending: { verifier: verifierSecret, state, returnTo: input.returnTo } });
        return { cookie, state, expiresAt: prepared.expiresAt, authorizationUrl: rootOrigin + '/authorize?request=' + prepared.nonce };
      }),
      completeBrowser: (input) => IdentityReplies.capture(async () => {
        const browser = browsers.get(input.cookie);
        if (!browser?.pending || browser.origin !== input.origin || browser.pending.state !== input.state) {
          throw new IdentityError('INVALID_PASS');
        }
        const tokens = await exchange.browser({
          code: input.code,
          clientId: 'browser:' + input.origin,
          redirectUri: input.origin + '/__mosetta__/identity/callback',
          verifier: browser.pending.verifier,
        });
        const returnTo = browser.pending.returnTo;
        browser.tokens = tokens;
        browser.pending = undefined;
        return { returnTo, sessionExpiresAt: tokens.sessionExpiresAt };
      }),
      revokeBrowser: (origin, cookie) => IdentityReplies.capture(async () => {
        const found = browsers.get(cookie);
        if (!found || found.origin !== origin) return false;
        if (found.tokens) {
          const proof = await verifier.verify(found.tokens.accessToken);
          await sessions.revoke(proof.sessionId, proof.personId, Math.floor(Date.now() / 1000));
        }
        browsers.delete(cookie);
        return true;
      }),
    };

    const identityConsumerEnv = {
      IDENTITY_AUTHORITY: identityAuthority,
      IDENTITY_ISSUER: rootOrigin,
      IDENTITY_AUDIENCE: audience,
      AUTHORIZATION_TTL_MS: '0',
    };

    // ---- Direct in-process Authority Bindings (portable Layer 3) ----
    const sourcePolicies = () => new RootSourcePolicies(() => new SqlRootSourcePolicies(primaryDb), release);
    const authorityRuntime = () => ({
      database: primaryDb,
      verifier,
      ttlMs: 0,
      providers: providersFor,
      permissions,
      sourcePolicy: sourcePolicies(),
      fetch: aliasFetch,
    });

    const contentAuthority = {
      bindContent: (target) => sourcePolicies().bind(target, 'content'),
      command: (projectId, pass, body, source) => authorityReply(async () => {
        assertProject(projectId);
        return rootContentController(
          projectId,
          {
            ...authorityRuntime(),
            schemas: createContentSchemas(serverSchemaBuilder),
            assertPublishedMedia: (database, id, document) => new MediaPublicationGuard(database).assertPublished(id, document),
          },
          source,
        ).handle(requestOf(CONTENT_COMMAND_PATH, pass, body));
      }),
      siteIcon: (projectId, pass, body, source) => authorityReply(async () => {
        assertProject(projectId);
        return rootSiteIconController(projectId, authorityRuntime(), source).handle(requestOf(SITE_ICON_COMMAND_PATH, pass, body));
      }),
    };

    const projectMemoryAuthority = {
      bindProjectMemory: (target) => sourcePolicies().bind(target, 'content'),
      projectMemory: (projectId, pass, body, source) => authorityReply(async () => {
        assertProject(projectId);
        if (!source) throw new IdentityError('FORBIDDEN');
        return portableProjectMemoryController(
          projectId,
          { ...authorityRuntime(), internalDatabase: (id) => internalDbOf(id) },
          source,
        ).fetch(requestOf(PROJECT_MEMORY_PATH, pass, body));
      }),
    };

    const resourceReadAuthority = {
      bindStore: async (projectId, pass) => {
        assertProject(projectId);
        const props = await captureResourceRead(authorityRuntime(), projectId, pass);
        return {
          fetch: async (request) => {
            try {
              assertProject(props.projectId);
              return await resourceReadFetch(authorityRuntime(), props, request, aliasFetch);
            } catch (error) {
              return IdentityHostAccess.failure(error);
            }
          },
        };
      },
    };

    const personalAuthority = {
      admit: (target) => IdentityReplies.capture(() => sourcePolicies().bind(target, 'personal')),
      check: (bound) => IdentityReplies.capture(async () => {
        if (bound.slot !== 'personal') throw new IdentityError('FORBIDDEN');
        await sourcePolicies().check(bound);
        return bound;
      }),
      invoke: (props, request) => {
        assertProject(props.projectId);
        return portablePersonalMemoryFetch(
          request,
          (original) => identityConsumerOf(identityConsumerEnv).interactive(original),
          props,
          { database: () => primaryDb, policies: sourcePolicies },
        );
      },
    };

    const previewAuthority = {
      issue: (projectId, pass, token, expiresAtMs) => IdentityReplies.capture(async () => {
        assertProject(projectId);
        return issuePreview({ ...authorityRuntime(), ticketKey: previewKey }, projectId, pass, token, expiresAtMs);
      }),
      open: (projectId, token, grant) => IdentityReplies.capture(async () => {
        assertProject(projectId);
        const opened = await openPreview(
          { database: primaryDb, providers: staticProvidersFor, ticketKey: previewKey },
          projectId,
          token,
          grant,
        );
        const reader = {
          fetch: async (request) => {
            try {
              return await previewFetch(
                { database: primaryDb, providers: staticProvidersFor, ticketKey: previewKey },
                opened.props,
                request,
                aliasFetch,
              );
            } catch (error) {
              return IdentityHostAccess.failure(error);
            }
          },
        };
        return { reader, isolationKey: opened.isolationKey };
      }),
    };

    // ---- Root Identity HTTP Server ----
    const handleRootHttp = async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/__mosetta_ping__') return new Response(null, { status: 204 });
      try {
        if (url.pathname === '/__fixture__/browser' && request.method === 'POST') {
          const input = await request.json();
          const person = typeof input.login === 'string' ? await personOf(input.login) : null;
          if (!person || (input.origin !== rootOrigin && !configured.some((one) => one.origin === input.origin))) {
            throw new IdentityError('INVALID_REQUEST');
          }
          const tokens = await manager.open({ personId: person.id, kind: 'session', label: 'Fixture browser' });
          const cookie = IdentitySecrets.random();
          browsers.set(cookie, { origin: input.origin, tokens });
          return Response.json({ cookie: BROWSER_SESSION_COOKIE + '=' + cookie, person });
        }
        if (url.pathname === '/.well-known/jwks.json') return Response.json(identityService.jwks());
        return await oauth.handle(request) ?? await consent.handle(request) ?? new Response(null, { status: 404 });
      } catch (error) {
        const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
        return Response.json({ error: { code: failure.code } }, { status: failure.status });
      }
    };

    servers.push(await listenHttpServer(rootPort, shutdownController.signal, handleRootHttp));

    // ---- Per-Site Loaders, Configs, Runners, and HTTP Servers ----
    const createLoader = () => {
      const loader = new NodeWorkerLoader({
        limits: {
          enforceSsrf: false,
          enforceProcessEnv: false,
          maxCpuMs: 5_000,
          maxWallMs: 30_000,
          maxSubrequests: 200,
          // Match workerd nodejs_compat for third-party bundles (e.g. Vercel AI SDK's unused @vercel/oidc imports).
          allowedNodeBuiltins: [...DEFAULT_ALLOWED_NODE_BUILTINS, 'node:fs', 'node:os'],
        },
      });
      loaders.push(loader);
      return loader;
    };

    const siteLoaders = new Map(configured.map((site) => [site.projectId, createLoader()]));
    const databaseGrant = (projectId) => () => appDbOf(projectId);

    const sitePortableEnvOf = (site) => ({
      ...site.text,
      PROJECT_ID: site.projectId,
      PUBLIC_ORIGIN: site.origin,
      IDENTITY_ISSUER: rootOrigin,
      LOADER: siteLoaders.get(site.projectId),
      CONTENT_AUTHORITY: contentAuthority,
      PROJECT_MEMORY_AUTHORITY: projectMemoryAuthority,
      RESOURCE_READ_AUTHORITY: resourceReadAuthority,
      PERSONAL_MEMORY_AUTHORITY: personalAuthority,
      PREVIEW_AUTHORITY: previewAuthority,
    });

    const siteConfigOf = (projectId) => {
      const site = configured.find((one) => one.projectId === projectId);
      if (!site) throw new Error(`Unknown configured fixture host: ${projectId}`);
      const base = portableHostConfigOf(sitePortableEnvOf(site), { databaseGrant });
      if (!shared) return base;
      // In shared mode, host secrets and technical service connections live in primary SQL, never project content.
      return { ...base, secrets: base.secrets?.withStore(() => new SqlSecrets(primaryDb)) };
    };

    const identityDiscovery = (request) => {
      if (!isHostResourceMetadata(request)) return null;
      return hostResourceMetadata(request, rootOrigin);
    };

    const createIdentity = (request, config) => new IdentityHostAccess(
      request,
      config.projectId ?? HOST_PROJECT,
      identityConsumerEnv,
      { editPages: config.editPages },
    );

    const runners = new Map();
    const runnerOf = (projectId, config) => {
      const key = JSON.stringify([projectId, config.providerOrigin, config.providers]);
      let runner = runners.get(key);
      if (!runner) {
        runner = new FactoryGate(config.loader, config.providerOrigin, aliasFetch, config.providers, edgeCache(), projectId);
        runners.set(key, runner);
      }
      return runner;
    };

    const connectionsOf = (projectId) => {
      const config = siteConfigOf(projectId);
      if (!config.secrets) throw new Error('The fixture host has no sealed connection store');
      return new SealedServiceConnections({ values: config.secrets, projectId, now: Date.now, cacheMs: 0 });
    };

    const installationsOf = (projectId) => new GuardedServiceInstallations(
      databaseOf(internalDbOf(projectId)),
      { step: () => Promise.reject(new IdentityError('FORBIDDEN')) },
    );

    const baseAuthorityEnv = {
      CONTENT_AUTHORITY: contentAuthority,
      PROJECT_MEMORY_AUTHORITY: projectMemoryAuthority,
      RESOURCE_READ_AUTHORITY: resourceReadAuthority,
      PERSONAL_MEMORY_AUTHORITY: personalAuthority,
      PREVIEW_AUTHORITY: previewAuthority,
    };

    const makeBaseExports = (serveInner) => ({
      StoreCapability: ({ props }) => createStoreCapability(props, aliasFetch),
      SecretsCapability: ({ props }) => ({
        get: async (name) => {
          const secrets = siteConfigOf(props.project).secrets;
          if (!secrets) throw new Error(`no secrets here for project ${props.project} (asked for ${name})`);
          return secrets.resolve(props.project, props.namespace, props.module, name);
        },
      }),
      DatabaseCapability: ({ props }) => appDbOf(props.project),
      PersonalMemory: ({ props }) => ({
        fetch: async (request) => {
          try {
            return await personalAuthorityFetch(request, personalAuthority, props);
          } catch (error) {
            return IdentityHostAccess.failure(error);
          }
        },
      }),
      CallerOutbound: ({ props }) => ({
        fetch: (request) => handleHostCallerOutbound(request, props, serveInner, {
          onError: (error) => IdentityHostAccess.failure(error),
        }),
      }),
    });

    const sharedCtx = {};
    const sharedServiceRuntime = (ctx) => ({
      contentSourcePolicy: hostContentSourcePolicyOf(baseAuthorityEnv),
      registry: {
        byId: (id) => registry.byId(id),
        byNamespace: (name) => registry.byNamespace(name),
        palette: (name) => registry.palette(name),
      },
      apiOrigin: null,
      project: async (origin) => {
        const site = configured.find((one) => one.origin === origin);
        return site ? registry.byId(site.projectId) : null;
      },
      origin: (project) => {
        const site = configured.find((one) => one.projectId === project.id);
        if (!site) throw new Error('Unknown configured project origin');
        return site.origin;
      },
      connections: (project) => connectionsOf(project.id),
      installations: (project) => installationsOf(project.id),
      publisher: (request, publisher, admit) => {
        const cfg = siteConfigOf(publisher.id);
        return serveHost(request, { ...cfg, serviceCall: (selected, run) => admit(selected, run) }, runnerOf(publisher.id, cfg), ctx);
      },
      forward: (request, content) => serveSharedByOrigin(request, content),
    });

    const serveSharedByOrigin = async (request, contentSource) => {
      try {
        const discovery = identityDiscovery(request);
        if (discovery) return discovery;
        const site = configured.find((one) => one.origin === new URL(request.url).origin);
        if (!site) return new Response(null, { status: 404 });
        const project = await registry.byId(site.projectId);
        if (!project || project.status !== 'active' || project.ready !== true) return new Response(null, { status: 404 });
        const base = siteConfigOf(project.id);
        const identity = createIdentity(request, base);
        const browser = await identity.handleBrowser();
        if (browser) return browser;
        const internalSql = databaseOf(internalDbOf(project.id));
        const services = {
          secret: base.sessionSecret,
          connections: connectionsOf(project.id),
          installations: installationsOf(project.id),
          fetch: aliasFetch,
          runAction: null,
          technical: new RootServiceTechnical({
            primary: primaryDb,
            internal: internalSql,
            projectId: project.id,
            origin: site.origin,
            secret: base.sessionSecret,
            project: async (origin) => {
              const target = configured.find((one) => one.origin === origin);
              if (!target) return null;
              const source = await catalogues.source(target.projectId);
              if (source.project.status !== 'active' || source.project.ready !== true || !source.sourceKey) {
                throw new IdentityError('FORBIDDEN');
              }
              return { id: source.project.id, sourceKey: source.sourceKey, generation: source.sourceGeneration };
            },
          }),
        };
        if (!base.secrets) throw new IdentityError('INVALID_CONFIG');
        const managedServices = {
          ...services,
          management: serviceManagementOf(identity, {
            database: primaryDb,
            internal: internalSql,
            projectId: project.id,
            host: services,
            secrets: base.secrets,
            verifier,
            ttlMs: 0,
            providers: providersFor,
            permissions,
            publisher: async (origin) => {
              const target = configured.find((one) => one.origin === origin);
              return target ? registry.byId(target.projectId) : null;
            },
          }),
        };
        const sourcePolicy = hostContentSourcePolicyOf(baseAuthorityEnv);
        const eventBase = { ...base, resourceReadAuthority, contentSourcePolicy: sourcePolicy };
        const assembled = {
          ...eventBase,
          identity,
          execution: hostExecutionOf(identity, eventBase, sharedCtx),
          preview: hostPreviewOf(request, project.id, identity, previewAuthority, base.sessionSecret),
          contentCommands: hostContentThrough(project.id, site.origin, identity, contentAuthority, contentSource),
          projectMemoryCommands: hostProjectMemoryThrough(project.id, identity, projectMemoryAuthority, contentSource),
          siteIcon: hostSiteIconThrough(project.id, site.origin, identity, contentAuthority, contentSource),
          personalExecution: personalAttachmentOf(identity, project.id, personalAuthority, sharedCtx),
          serviceCall: serviceCallFor(identity, sharedCtx, { projectId: project.id, origin: site.origin, services: managedServices }),
        };
        return await serveHost(request, assembled, runnerOf(project.id, base), sharedCtx);
      } catch (error) {
        return IdentityHostAccess.failure(error);
      }
    };

    Object.assign(sharedCtx, {
      exports: {
        ...makeBaseExports((forwarded, content) => serveSharedByOrigin(forwarded, content)),
        CallerOutbound: ({ props }) => ({
          fetch: async (request) => {
            try {
              const forwarded = callerOutboundRequest(request, props);
              if (forwarded instanceof Response) return forwarded;
              if ([CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH, SITE_ICON_COMMAND_PATH].includes(new URL(forwarded.url).pathname) && !props.content) {
                throw new IdentityError('FORBIDDEN');
              }
              return await serveSharedByOrigin(forwarded, props.content);
            } catch (error) {
              return IdentityHostAccess.failure(error);
            }
          },
        }),
        ServiceInvocation: ({ props }) => ({
          fetch: (request) => serviceInvocationFetch(request, { env: identityConsumerEnv, ctx: sharedCtx, props, runtime: sharedServiceRuntime(sharedCtx) }),
        }),
        ServiceCallback: ({ props }) => ({
          fetch: (request) => serviceCallbackFetch(request, { env: identityConsumerEnv, ctx: sharedCtx, props, runtime: sharedServiceRuntime(sharedCtx) }),
        }),
      },
    });

    for (const site of configured) {
      if (shared) {
        servers.push(await listenHttpServer(site.port, shutdownController.signal, (req) => serveSharedByOrigin(req)));
      } else {
        const siteEnv = sitePortableEnvOf(site);
        const standaloneCtx = {};
        const serveSiteStandalone = (request, contentSource) => serveStandaloneHost(request, {
          env: siteEnv,
          ctx: standaloneCtx,
          contentSource,
          config: () => siteConfigOf(site.projectId),
          runner: (cfg) => runnerOf(site.projectId, cfg),
          identityDiscovery,
          createIdentity,
          onError: (error) => IdentityHostAccess.failure(error),
        });
        Object.assign(standaloneCtx, {
          exports: makeBaseExports((forwarded, content) => serveSiteStandalone(forwarded, content)),
        });
        servers.push(await listenHttpServer(site.port, shutdownController.signal, (req) => serveSiteStandalone(req)));
      }
    }

    // ---- Test Client Helpers ----
    const rootAsk = (pathname, { method = 'GET', body, cookie, headers = {}, redirect = 'manual' } = {}) => fetch(rootOrigin + pathname, {
      method,
      redirect,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(cookie ? { cookie } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });

    const cookieOf = async (login, site) => {
      const origin = configured.find(({ name }) => name === site)?.origin ?? site;
      const answer = await rootAsk('/__fixture__/browser', { method: 'POST', body: { login, origin } });
      const value = await answer.json();
      if (!answer.ok || typeof value.cookie !== 'string') {
        throw new Error('Could not create the fixture browser session');
      }
      return value.cookie;
    };

    const siteClients = Object.fromEntries(configured.map((site) => [site.name, {
      origin: site.origin,
      projectId: site.projectId,
      cookieOf: (login) => cookieOf(login, site.name),
      ask: (pathname, { method = 'GET', body, cookie, headers = {} } = {}) => fetch(site.origin + pathname, {
        method,
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(cookie ? { cookie, ...('origin' in headers || 'sec-fetch-site' in headers ? {} : { 'sec-fetch-site': 'same-origin' }) } : {}),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    }]));

    let closePromise = null;
    const close = () => {
      if (closePromise) return closePromise;
      closePromise = cleanupAll();
      return closePromise;
    };

    return { dir, rootPort, rootOrigin, audience, sites: siteClients, cookieOf, rootAsk, close };
  } catch (error) {
    await cleanupAll();
    throw error;
  }
}
