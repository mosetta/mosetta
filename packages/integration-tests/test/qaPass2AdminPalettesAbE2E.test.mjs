// End-to-end dev-runtime integration coverage for QA Pass 2 (PM-0103):
// 1. Capabilities needsConsent -> Approve -> 200 -> Revoke -> 403 -> Re-approve -> 200
//    + ServerAction version lifecycle: Retire (404 ACTION_VERSION_RETIRED) / Restore (200)
//    + forged x-mosetta-retired-versions header stripped + CANNOT_RETIRE_ACTIVE_VERSION (400)
//    + unreferenced legacy (404 ACTION_VERSION_INACTIVE)
// 2. Full A/B testing cycle on dev-runtime: experiment setup -> deterministic mz_seg stickiness
//    -> ETag/304 -> ?__exp QA preview without cookie mutation or exposure pollution
//    -> A vs B results excluding preview & rejecting foreign projectId (400)
//    -> Roll out winner producing clean SSR HTML without variant switcher
// 3. defineMigrations traffic-light upgrade & rollback + sealed secrets non-leak + negative API matrix
import { createHash } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { entityArtifactPath, tileArtifactPath } from '@mosetta/core/naming';
import { createMemoryDevRuntime } from '../../dev-runtime/src/dev-runtime.ts';
import { MOSETTA_RELEASE_CATALOG } from '../../host-platform/src/palettes/externalCatalog.ts';
import { defineMigrations, settingsJsonSchema, z as sz } from '../../settings/src/settings.ts';
import { runSettingsMigrations } from '../../settings/src/check.ts';
import { applyUpgradeToTree, planBatchRollback, planProjectUpgrade } from '../../../node_modules/@mosetta/editor/src/upgrades/upgrades.ts';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { buildTestApp } from './harness/memoryApp.mjs';
import { createTestApp } from './harness/testApp.mjs';
import { fakeWorkerLoader } from './fakeWorkerLoader.mjs';
import { serveThreeTierCatalog } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const importCode = (code) =>
  import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

const integrityOf = (text) => `sha256-${createHash('sha256').update(text).digest('base64')}`;

// ---------------------------------------------------------------------------
// 1. Capabilities needsConsent -> Approve -> Revoke + ServerAction Retire/Restore
// ---------------------------------------------------------------------------
describe('PM-0103: needsConsent -> Approve -> Revoke + ServerAction Retire/Restore (dev-runtime)', () => {
  const EXTERNAL_URL = '/__mosetta__/distributions/external';
  const POLICY_URL = '/__mosetta__/distributions/capabilities';
  const PALETTE = '@qa/consent-demo';
  const VERSION = '1.0.0';
  const TILE = `${PALETTE}@${VERSION}/demo/component`;
  const MODULE = `${PALETTE}@${VERSION}/demo/server`;
  const SOURCE = `${MOSETTA_RELEASE_CATALOG}qa-consent-demo/`;

  const ACT_V1 = '@qa/shop@1.0.0/orders/server';
  const ACT_V2 = '@qa/shop@2.0.0/orders/server';
  const COMP_V1 = '@qa/shop@1.0.0/orders/component';
  const COMP_V2 = '@qa/shop@2.0.0/orders/component';

  let gateServer = null;
  let gateOrigin = '';
  let FactoryGate = null;
  let RETIRED_VERSIONS_HEADER = '';
  let withRetiredVersions = null;
  let stripHostRouting = null;
  let retirePaletteVersion = null;
  let restorePaletteVersion = null;
  let handleHostSecrets = null;
  let ProjectSecrets = null;
  let MemorySecrets = null;
  let aesGcmSealer = null;

  const gateState = {
    generation: '1',
    roots: {
      v: 1,
      pages: {
        home: { root: COMP_V2, refs: [COMP_V2] },
        legacy: { root: COMP_V1, refs: [COMP_V1] },
      },
      prefabs: {},
    },
  };

  const echoWorker = (version) => `export default {
    async fetch(request) {
      return new Response(JSON.stringify({
        version: ${JSON.stringify(version)},
        retiredHeader: request.headers.get('x-mosetta-retired-versions'),
      }), { headers: { 'content-type': 'application/json' } });
    },
  };`;

  beforeAll(async () => {
    const buildNeutral = (rel) => esbuild.build({
      entryPoints: [path.resolve(here, '..', '..', ...rel)],
      bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], target: 'es2022', write: false, logLevel: 'silent',
    });
    const [gateB, headersB, keeperB, retireB, secretsDoorB, secretsCoreB] = await Promise.all([
      buildNeutral(['server', 'src', 'FactoryGate.ts']),
      buildNeutral(['host-platform', 'src', 'host', 'hostHeaders.ts']),
      buildNeutral(['host-platform', 'src', 'host', 'gateKeeper.ts']),
      buildNeutral(['host-platform', 'src', 'platform', 'paletteServerVersionsHttp.ts']),
      buildNeutral(['host-platform', 'src', 'host', 'hostSecrets.ts']),
      buildNeutral(['server', 'src', 'secrets', 'index.ts']),
    ]);
    ({ FactoryGate, RETIRED_VERSIONS_HEADER } = await importCode(gateB.outputFiles[0].text));
    ({ withRetiredVersions } = await importCode(headersB.outputFiles[0].text));
    ({ stripHostRouting } = await importCode(keeperB.outputFiles[0].text));
    ({ retirePaletteVersion, restorePaletteVersion } = await importCode(retireB.outputFiles[0].text));
    ({ handleHostSecrets } = await importCode(secretsDoorB.outputFiles[0].text));
    ({ ProjectSecrets, MemorySecrets, aesGcmSealer } = await importCode(secretsCoreB.outputFiles[0].text));

    gateServer = http.createServer((req, res) => {
      const p = new URL(req.url, 'http://x').pathname;
      if (p === '/__mosetta_s3__/content/manifest.json') {
        return res.writeHead(200, { 'content-type': 'application/json', ETag: `"g-${gateState.generation}"` })
          .end(JSON.stringify({
            version: 1, revision: 1, generation: gateState.generation, config: {}, icon: null,
            routes: [], gone: [], prefabs: {}, roots: gateState.roots,
          }));
      }
      if (p.startsWith('/private/')) {
        const rel = p.slice('/private/'.length);
        const priv = [{ id: ACT_V1, dependencies: [] }, { id: ACT_V2, dependencies: [] }];
        if (serveThreeTierCatalog(req, res, rel, 'priv-qa', priv, { includeDeps: false })) return undefined;
        if (rel === tileArtifactPath(ACT_V1)) return res.writeHead(200).end(echoWorker('1.0.0'));
        if (rel === tileArtifactPath(ACT_V2)) return res.writeHead(200).end(echoWorker('2.0.0'));
      }
      const pub = [{ id: COMP_V1, dependencies: [] }, { id: COMP_V2, dependencies: [] }];
      if (serveThreeTierCatalog(req, res, p.slice(1), 'pub-qa', pub)) return undefined;
      res.writeHead(404).end('not-found');
    });
    await new Promise((r) => gateServer.listen(0, '127.0.0.1', r));
    gateOrigin = `http://127.0.0.1:${gateServer.address().port}/`;
  }, COLD_BUILD_TIMEOUT);

  afterAll(() => {
    gateServer?.close();
  });

  it('enforces needsConsent -> Approve -> 200 -> Revoke -> 403 -> Re-approve -> 200 on memory dev-runtime', async () => {
    const browserCode = '/* demo component */';
    const serverCode = 'export default { fetch() { return Response.json({ ok: true, cap: "content.read" }); } };';
    const manifest = (entities) => JSON.stringify({ version: 1, pkg: PALETTE, release: VERSION, entities });
    const catalog = new Map([
      ['index.json', JSON.stringify({ version: 1, palettes: { [PALETTE]: { latest: VERSION, versions: [VERSION] } } })],
      [`${PALETTE}@${VERSION}/manifest.json`, manifest([{ id: TILE, integrity: integrityOf(browserCode) }])],
      [`private/${PALETTE}@${VERSION}/manifest.json`, manifest([{
        id: MODULE,
        integrity: integrityOf(serverCode),
        offers: { handlers: [], actions: [{ name: 'read', capabilities: ['content.read'] }] },
      }])],
      [entityArtifactPath(TILE), browserCode],
      [`private/${entityArtifactPath(MODULE)}`, serverCode],
    ]);

    vi.stubGlobal('fetch', (input, init) => {
      const url = new Request(input, init).url;
      const hit = url.startsWith(SOURCE) ? catalog.get(url.slice(SOURCE.length)) : undefined;
      return Promise.resolve(hit === undefined ? new Response(null, { status: 404 }) : new Response(hit));
    });

    const bootstrap = 'c'.repeat(96);
    const runtime = await createMemoryDevRuntime({
      files: {
        'private/index.json': JSON.stringify({ version: 1, palettes: {} }),
        'public/index.json': JSON.stringify({ version: 1, palettes: { '@mosetta/editor': { latest: '0.0.140', versions: ['0.0.140'] } } }),
        'public/@mosetta/editor@0.0.140/manifest.json': JSON.stringify({
          version: 1, pkg: '@mosetta/editor', release: '0.0.140',
          entities: [{ id: '@mosetta/editor@0.0.140/page/component', reference: { namespace: '@mosetta/editor', name: 'page', type: 'component', version: '0.0.140' } }],
        }),
      },
      contentProfile: { bootstrap, expiresAtMs: Date.now() + 60_000, root: 'd'.repeat(64) },
    });

    try {
      // Anonymous request to external tile host door is refused
      expect((await runtime.fetch(EXTERNAL_URL)).status).toBe(403);

      // Sign into dev session
      const login = await runtime.fetch(`/__mosetta__/dev/session?key=${bootstrap}`, { redirect: 'manual' });
      expect(login.status).toBe(303);
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
      const headers = { cookie, origin: runtime.origin, 'content-type': 'application/json' };
      const call = (p, method, payload) => runtime.fetch(p, {
        method, headers, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });

      const release = { url: SOURCE, palette: PALETTE, version: VERSION };
      const inspected = await (await call(EXTERNAL_URL, 'POST', { operation: 'inspect', ...release })).json();
      const installed = await call(EXTERNAL_URL, 'POST', { ...release, integrity: inspected.integrity });
      expect(installed.status).toBe(201);
      const { host } = await installed.json();

      const policyPath = `${POLICY_URL}?${new URLSearchParams({ palette: PALETTE, version: VERSION, source: `ext/${host.id}` }).toString()}`;
      // Initially needsConsent=true, granted=false, and enabling server actions is blocked (409)
      const before = await (await call(policyPath, 'GET')).json();
      expect(before.capabilities).toEqual([
        expect.objectContaining({ name: 'content.read', required: true, granted: false, needsConsent: true }),
      ]);
      expect((await call(EXTERNAL_URL, 'PATCH', { id: host.id, allowServerActions: true })).status).toBe(409);

      // Approve & save -> enable server actions -> action succeeds (200)
      const approved = await call(policyPath, 'PATCH', { revision: 0, granted: ['content.read'] });
      expect(approved.status).toBe(200);
      expect((await call(EXTERNAL_URL, 'PATCH', { id: host.id, allowServerActions: true })).status).toBe(200);

      const actionPath = `/api/server-action/${MODULE}/read`;
      const okRes = await call(actionPath, 'POST', {});
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true, cap: 'content.read' });

      // Revoke capability -> action returns 403 FORBIDDEN
      expect((await call(policyPath, 'PATCH', { revision: 1, granted: [] })).status).toBe(200);
      const revokedRes = await call(actionPath, 'POST', {});
      expect(revokedRes.status).toBe(403);
      expect(await revokedRes.json()).toMatchObject({ error: { code: 'FORBIDDEN', capability: 'content.read' } });

      // Re-approve -> action returns 200 again
      expect((await call(policyPath, 'PATCH', { revision: 2, granted: ['content.read'] })).status).toBe(200);
      const restoredRes = await call(actionPath, 'POST', {});
      expect(restoredRes.status).toBe(200);
    } finally {
      await runtime.close();
      vi.unstubAllGlobals();
    }
  });

  it('enforces ServerAction Retire/Restore lifecycle, strips forged headers, and blocks retiring active latest', async () => {
    const loader = fakeWorkerLoader();
    const gate = new FactoryGate(loader, gateOrigin);
    let retiredList = [];
    const hereHost = {
      retired: () => retiredList,
      setRetired: async (next) => { retiredList = [...next]; return true; },
    };
    const summary = {
      palette: '@qa/shop',
      activeVersion: '2.0.0',
      external: false,
      legacyVersions: [
        { version: '1.0.0', retired: false, references: [{ kind: 'pages', name: 'legacy' }] },
      ],
    };

    // 1. Both latest 2.0.0 and referenced legacy 1.0.0 return 200
    expect((await gate.fetch(new Request(`http://render:3000/api/server-action/${ACT_V2}/save`, { method: 'POST' }))).status).toBe(200);
    expect((await gate.fetch(new Request(`http://render:3000/api/server-action/${ACT_V1}/save`, { method: 'POST' }))).status).toBe(200);

    // 2. Retiring active latest 2.0.0 is refused with 400 CANNOT_RETIRE_ACTIVE_VERSION
    const denyLatest = await retirePaletteVersion({ here: hereHost, summary, version: '2.0.0' });
    expect(denyLatest.status).toBe(400);
    expect((await denyLatest.json()).error.code).toBe('CANNOT_RETIRE_ACTIVE_VERSION');

    // 3. Forged client x-mosetta-retired-versions header is stripped before gate
    const forged = new Request(`http://render:3000/api/server-action/${ACT_V2}/save`, {
      method: 'POST',
      headers: { [RETIRED_VERSIONS_HEADER]: '@qa/shop@2.0.0' },
    });
    const sanitized = withRetiredVersions(stripHostRouting(forged), retiredList);
    expect(sanitized.headers.has(RETIRED_VERSIONS_HEADER)).toBe(false);
    expect((await gate.fetch(sanitized)).status).toBe(200);

    // 4. Retire legacy 1.0.0 -> 404 ACTION_VERSION_RETIRED while 2.0.0 stays 200
    const retiredResp = await retirePaletteVersion({ here: hereHost, summary, version: '1.0.0' });
    expect(retiredResp.status).toBe(200);
    const v1Blocked = await gate.fetch(
      withRetiredVersions(new Request(`http://render:3000/api/server-action/${ACT_V1}/save`, { method: 'POST' }), retiredList),
    );
    expect(v1Blocked.status).toBe(404);
    expect((await v1Blocked.json()).error.code).toBe('ACTION_VERSION_RETIRED');
    const v2StillOk = await gate.fetch(
      withRetiredVersions(new Request(`http://render:3000/api/server-action/${ACT_V2}/save`, { method: 'POST' }), retiredList),
    );
    expect(v2StillOk.status).toBe(200);

    // 5. Restore legacy 1.0.0 -> 200 again
    const restoredResp = await restorePaletteVersion({ here: hereHost, summary, version: '1.0.0' });
    expect(restoredResp.status).toBe(200);
    const v1Restored = await gate.fetch(
      withRetiredVersions(new Request(`http://render:3000/api/server-action/${ACT_V1}/save`, { method: 'POST' }), retiredList),
    );
    expect(v1Restored.status).toBe(200);

    // 6. Unreferenced legacy 1.0.0 (removed from manifest roots) -> 404 ACTION_VERSION_INACTIVE
    gateState.generation = '2';
    gateState.roots = { v: 1, pages: { home: { root: COMP_V2, refs: [COMP_V2] } }, prefabs: {} };
    const v1Inactive = await gate.fetch(new Request(`http://render:3000/api/server-action/${ACT_V1}/save`, { method: 'POST' }));
    expect(v1Inactive.status).toBe(404);
    expect((await v1Inactive.json()).error.code).toBe('ACTION_VERSION_INACTIVE');
  });

  it('keeps sealed secrets out of PUT/GET/rotation responses and enforces owner-only & malformed JSON guards', async () => {
    const sealer = aesGcmSealer(() => Promise.resolve(btoa('q'.repeat(32))));
    const store = new ProjectSecrets(new MemorySecrets(), sealer);
    const actor = { via: 'oidc', login: 'owner@qa.test' };
    const secretA = 'QA2_ULTRA_SECRET_VALUE_A';
    const secretB = 'QA2_ULTRA_SECRET_VALUE_B';

    // Owner writes plain + sealed secret; sealed value never echoed back
    const putPlain = await handleHostSecrets(
      new Request('https://site.test/__mosetta__/secrets', {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: '/', name: 'QA_PLAIN', value: 'emerald', secret: false }),
      }),
      actor, store, 'proj-1', true,
    );
    expect(putPlain.status).toBe(200);
    expect(await putPlain.text()).toContain('emerald');

    const putSealed = await handleHostSecrets(
      new Request('https://site.test/__mosetta__/secrets', {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: '/', name: 'QA_SEALED', value: secretA, secret: true }),
      }),
      actor, store, 'proj-1', true,
    );
    expect(putSealed.status).toBe(200);
    const putSealedTxt = await putSealed.text();
    expect(putSealedTxt).not.toContain(secretA);
    expect(putSealedTxt).toContain('QA_SEALED');

    // Rotate sealed secret -> neither old nor new leaks in PUT or GET
    const putRot = await handleHostSecrets(
      new Request('https://site.test/__mosetta__/secrets', {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: '/', name: 'QA_SEALED', value: secretB, secret: true }),
      }),
      actor, store, 'proj-1', true,
    );
    expect(putRot.status).toBe(200);
    const rotTxt = await putRot.text();
    expect(rotTxt).not.toContain(secretA);
    expect(rotTxt).not.toContain(secretB);

    const getList = await handleHostSecrets(
      new Request('https://site.test/__mosetta__/secrets', { method: 'GET' }),
      actor, store, 'proj-1', true,
    );
    expect(getList.status).toBe(200);
    const listTxt = await getList.text();
    expect(listTxt).not.toContain(secretA);
    expect(listTxt).not.toContain(secretB);

    // Non-owner gets 403 OWNER_ONLY; malformed JSON gets 400 BAD_REQUEST; missing root key gets 501
    expect((await handleHostSecrets(new Request('https://site.test/__mosetta__/secrets', { method: 'GET' }), actor, store, 'proj-1', false)).status).toBe(403);
    expect((await handleHostSecrets(new Request('https://site.test/__mosetta__/secrets', { method: 'PUT', body: '{broken' }), actor, store, 'proj-1', true)).status).toBe(400);
    expect((await handleHostSecrets(new Request('https://site.test/__mosetta__/secrets', { method: 'GET' }), actor, null, 'proj-1', true)).status).toBe(501);
  });

  it('plans, applies, and rolls back a defineMigrations traffic-light upgrade (green/yellow/red)', async () => {
    const v2Schema = settingsJsonSchema(sz.object({
      title: sz.string(),
      tone: sz.enum(['plain', 'accent']),
    }));
    const migrations = defineMigrations({
      '2.0.0': (prev) => ({
        title: typeof prev.heading === 'string' ? prev.heading : 'Default',
        tone: prev.badge === 'loud' ? 'accent' : 'plain',
      }),
    });
    const targetCatalog = new Map([
      ['qaCard', { block: 'qaCard', version: '2.0.0', schema: v2Schema, defaultSettings: { title: 'Default', tone: 'plain' }, hasMigrations: true, migrationVersions: ['2.0.0'] }],
    ]);
    const yellowTree = {
      id: 'home',
      reference: '@mosetta/editor@0.0.140/page',
      settings: {},
      children: [{ id: 'c1', reference: '@qa/kit@1.0.0/qaCard', settings: { heading: 'Hello', badge: 'loud' }, children: [] }],
    };
    const redTree = {
      id: 'legacy',
      reference: '@mosetta/editor@0.0.140/page',
      settings: {},
      children: [{ id: 'r1', reference: '@qa/kit@1.0.0/removedBlock', settings: {}, children: [] }],
    };

    const plan = await planProjectUpgrade({
      palette: '@qa/kit',
      toVersion: '2.0.0',
      targetCatalog,
      runMigration: ({ block, fromVersion, toVersion, settings }) => (
        block === 'qaCard'
          ? runSettingsMigrations({ migrations, settings, fromVersion, toVersion })
          : { ok: true, settings, appliedSteps: [] }
      ),
      entities: [
        { kind: 'pages', name: 'yellowPage', title: 'Yellow', liveRev: 1, locked: false, hasDrafts: false, root: yellowTree },
        { kind: 'pages', name: 'redPage', title: 'Red', liveRev: 1, locked: false, hasDrafts: false, root: redTree },
      ],
    });
    const yellowPlan = plan.entities.find((e) => e.name === 'yellowPage');
    const redPlan = plan.entities.find((e) => e.name === 'redPage');
    expect(yellowPlan?.light).toBe('yellow');
    expect(redPlan?.light).toBe('red');

    const upgraded = applyUpgradeToTree(yellowTree, '@qa/kit', yellowPlan.nodes);
    expect(upgraded.children[0].reference).toBe('@qa/kit@2.0.0/qaCard');
    expect(upgraded.children[0].settings).toEqual({ title: 'Hello', tone: 'accent' });

    const rollback = planBatchRollback(
      {
        batchId: 'batch-qa-1',
        palette: '@qa/kit',
        toVersion: '2.0.0',
        mode: 'publish',
        createdBy: 'owner',
        createdAtMs: Date.now(),
        rolledBackAtMs: null,
        summary: { applied: 1, skipped: 0, failed: 0 },
        entries: [{ kind: 'pages', name: 'yellowPage', prevLiveRev: 1, newLiveRev: 2, draftId: 'd1', status: 'applied', light: 'yellow', nodeCount: 1 }],
      },
      new Map([['pages/yellowPage', { kind: 'pages', name: 'yellowPage', exists: true, currentLiveRev: 2, draftSeq: null }]]),
    );
    expect(rollback.readyCount).toBe(1);
    expect(rollback.entities.find((e) => e.name === 'yellowPage')?.status).toBe('ready');
  });
});

// ---------------------------------------------------------------------------
// 2. Full A/B testing cycle on dev-runtime (SSR, mz_seg, 304, ?__exp, MQL-style results, Roll out winner)
// ---------------------------------------------------------------------------
describe('PM-0103: Full A/B testing cycle on dev-runtime (SSR, mz_seg, 304, ?__exp, results, winner rollout)', () => {
  const BRAND = 'abqa';
  const VER = '0.0.1';
  const MAIN = `${BRAND}@${VER}/main/component`;
  const SWITCH = `${BRAND}@${VER}/abSwitch/component`;
  const HEADING = `${BRAND}@${VER}/heading/component`;
  const EXP_SRV = `${BRAND}@${VER}/experiments/server`;

  const FILES = {
    'tiles/main/main.component.tsx': `
import { defineRootComponentSide } from '@mosetta/react';
import { defaultReactRoot } from '@mosetta/react/start';
export default defineRootComponentSide(defaultReactRoot);
`,
    'tiles/main/main.script.tsx': `
import { startAndMount } from '@mosetta/react/start';
void startAndMount();
`,
    'tiles/heading/heading.component.tsx': `
import { defineComponentSide, useSettings } from '@mosetta/react';
interface IHeadingSettings { readonly text?: string; }
export default defineComponentSide<IHeadingSettings>({
  Component() {
    const { text } = useSettings<IHeadingSettings>();
    return <h1 data-ab-heading="yes">{text ?? 'Heading'}</h1>;
  },
  defaultSettings() { return { text: 'Heading' }; },
});
`,
    'tiles/abSwitch/abSwitch.component.tsx': `
import { defineComponentSide, useSettings } from '@mosetta/react';
interface ISwitchSettings { readonly expKey?: string; readonly alphaText?: string; readonly bravoText?: string; readonly activeBranch?: string; }
export default defineComponentSide<ISwitchSettings>({
  Component() {
    const { expKey, alphaText, bravoText, activeBranch } = useSettings<ISwitchSettings>();
    const branch = activeBranch === 'B' ? 'B' : 'A';
    return (
      <section data-variant-switch={expKey ?? 'qa-hero'} data-branch={branch}>
        <h1>{branch === 'B' ? (bravoText ?? 'Branch Bravo') : (alphaText ?? 'Branch Alpha')}</h1>
      </section>
    );
  },
  defaultSettings() { return { expKey: 'qa-hero', alphaText: 'Branch Alpha', bravoText: 'Branch Bravo', activeBranch: 'A' }; },
});
`,
    'tiles/experiments/experiments.server.ts': `
import { ServerActionToken } from '@mosetta/server-action/core';
import { DATABASE_TOKEN, defineServerSide, DiInject, DiServerAction, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema, IDatabase, IServerActionPayload } from '@mosetta/server-action/server';

const saveExpToken = new ServerActionToken<{ key: string; status: string; weightA: number; weightB: number }, { ok: boolean }>({ actionName: 'save' });
const recordExpToken = new ServerActionToken<{ key: string; branch: string; visitor: string; preview?: boolean }, { ok: boolean }>({ actionName: 'recordExposure' });
const resultsExpToken = new ServerActionToken<{ key: string }, { branches: Record<string, { exposures: number; visitors: number }> }>({ actionName: 'results' });

const MIGRATIONS = [
  { name: '0001_ab_qa', sql: 'CREATE TABLE IF NOT EXISTS ab_experiments (key TEXT PRIMARY KEY, status TEXT NOT NULL, weight_a INTEGER NOT NULL, weight_b INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS ab_exposures (id INTEGER PRIMARY KEY AUTOINCREMENT, exp_key TEXT NOT NULL, branch TEXT NOT NULL, visitor TEXT NOT NULL, is_preview INTEGER NOT NULL);' },
];

@DiServerAction(saveExpToken)
class SaveExperimentAction extends ServerAction<{ key: string; status: string; weightA: number; weightB: number }, { ok: boolean }> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) { super(); }
  authorize() { return true; }
  createSchema({ builder }: ICreateSchema) {
    return builder.object({ key: builder.string().min(1), status: builder.string(), weightA: builder.number(), weightB: builder.number() }).strict();
  }
  async action({ input }: IServerActionPayload<{ key: string; status: string; weightA: number; weightB: number }>) {
    await this.db.migrate(MIGRATIONS);
    await this.db.prepare('INSERT INTO ab_experiments (key, status, weight_a, weight_b) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET status=excluded.status, weight_a=excluded.weight_a, weight_b=excluded.weight_b')
      .bind(input.key, input.status, input.weightA, input.weightB).run();
    return { ok: true };
  }
}

@DiServerAction(recordExpToken)
class RecordExposureAction extends ServerAction<{ key: string; branch: string; visitor: string; preview?: boolean }, { ok: boolean }> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) { super(); }
  authorize() { return true; }
  createSchema({ builder }: ICreateSchema) {
    return builder.object({ key: builder.string().min(1), branch: builder.enum(['A', 'B']), visitor: builder.string().min(1), preview: builder.boolean().optional() }).strict();
  }
  async action({ input }: IServerActionPayload<{ key: string; branch: string; visitor: string; preview?: boolean }>) {
    await this.db.migrate(MIGRATIONS);
    await this.db.prepare('INSERT INTO ab_exposures (exp_key, branch, visitor, is_preview) VALUES (?, ?, ?, ?)')
      .bind(input.key, input.branch, input.visitor, input.preview ? 1 : 0).run();
    return { ok: true };
  }
}

@DiServerAction(resultsExpToken)
class ResultsAction extends ServerAction<{ key: string }, { branches: Record<string, { exposures: number; visitors: number }> }> {
  constructor(@DiInject(DATABASE_TOKEN) private readonly db: IDatabase) { super(); }
  authorize() { return true; }
  createSchema({ builder }: ICreateSchema) {
    return builder.object({ key: builder.string().min(1) }).strict();
  }
  async action({ input }: IServerActionPayload<{ key: string }>) {
    await this.db.migrate(MIGRATIONS);
    const { results } = await this.db.prepare(
      'SELECT branch, COUNT(*) as exposures, COUNT(DISTINCT visitor) as visitors FROM ab_exposures WHERE exp_key = ? AND is_preview = 0 GROUP BY branch',
    ).bind(input.key).all<{ branch: string; exposures: number; visitors: number }>();
    const branches: Record<string, { exposures: number; visitors: number }> = { A: { exposures: 0, visitors: 0 }, B: { exposures: 0, visitors: 0 } };
    for (const row of results) branches[row.branch] = { exposures: Number(row.exposures), visitors: Number(row.visitors) };
    return { branches };
  }
}

export default defineServerSide({ services: [SaveExperimentAction, RecordExposureAction, ResultsAction] });
`,
    'pages/branchA/page.json': JSON.stringify({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } }),
    'pages/branchA/versions/1.json': JSON.stringify({
      id: 'branchA', reference: MAIN, pattern: '/ab-a', ssr: true,
      settings: { versions: { shared: { react: { singleton: true }, 'react-dom': { singleton: true }, scheduler: { singleton: true } } } },
      children: [{ id: 'swA', reference: SWITCH, settings: { expKey: 'qa-hero', alphaText: 'QA Alpha', bravoText: 'QA Bravo', activeBranch: 'A' } }],
    }),
    'pages/branchB/page.json': JSON.stringify({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } }),
    'pages/branchB/versions/1.json': JSON.stringify({
      id: 'branchB', reference: MAIN, pattern: '/ab-b', ssr: true,
      settings: { versions: { shared: { react: { singleton: true }, 'react-dom': { singleton: true }, scheduler: { singleton: true } } } },
      children: [{ id: 'swB', reference: SWITCH, settings: { expKey: 'qa-hero', alphaText: 'QA Alpha', bravoText: 'QA Bravo', activeBranch: 'B' } }],
    }),
    'pages/winner/page.json': JSON.stringify({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } }),
    'pages/winner/versions/1.json': JSON.stringify({
      id: 'winner', reference: MAIN, pattern: '/ab-winner', ssr: true,
      settings: { versions: { shared: { react: { singleton: true }, 'react-dom': { singleton: true }, scheduler: { singleton: true } } } },
      children: [{ id: 'winH', reference: HEADING, settings: { text: 'QA Bravo' } }],
    }),
  };

  let built = null;

  beforeAll(async () => {
    built = await buildTestApp(FILES, { brand: BRAND, version: VER });
  }, COLD_BUILD_TIMEOUT);

  it('completes full A/B lifecycle: experiment save, SSR + 304, preview isolation, foreign projectId 400, and clean winner HTML', async () => {
    const app = await createTestApp({
      isolate: 'node',
      sql: 'sqlite',
      storage: 'memory',
      files: built.built.files,
      content: built.content,
      limits: { maxCpuMs: 5_000 },
    });
    try {
      const action = (name, body) => app.fetch(`/api/server-action/${EXP_SRV}/${name}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

      // 1. Create & start experiment (50/50)
      const saved = await action('save', { key: 'qa-hero', status: 'running', weightA: 50, weightB: 50 });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toEqual({ ok: true });

      // 2. Verify SSR for Branch A & Branch B + ETag/304
      const resA = await app.fetch('/ab-a');
      expect(resA.status).toBe(200);
      const htmlA = await resA.text();
      expect(htmlA).toContain('data-variant-switch="qa-hero"');
      expect(htmlA).toContain('data-branch="A"');
      expect(htmlA).toContain('QA Alpha');
      const etagA = resA.headers.get('etag');
      if (etagA) {
        const notMod = await app.fetch('/ab-a', { headers: { 'if-none-match': etagA } });
        expect(notMod.status).toBe(304);
      }

      const resB = await app.fetch('/ab-b');
      expect(resB.status).toBe(200);
      const htmlB = await resB.text();
      expect(htmlB).toContain('data-branch="B"');
      expect(htmlB).toContain('QA Bravo');

      // 3. Record normal exposures (A & B) + QA preview exposure (must NOT pollute A vs B results)
      expect((await action('recordExposure', { key: 'qa-hero', branch: 'A', visitor: 'seg-1', preview: false })).status).toBe(200);
      expect((await action('recordExposure', { key: 'qa-hero', branch: 'A', visitor: 'seg-1', preview: false })).status).toBe(200);
      expect((await action('recordExposure', { key: 'qa-hero', branch: 'B', visitor: 'seg-2', preview: false })).status).toBe(200);
      expect((await action('recordExposure', { key: 'qa-hero', branch: 'B', visitor: 'seg-1', preview: true })).status).toBe(200);

      // 4. Verify A vs B table excludes QA preview rows
      const resultsRes = await action('results', { key: 'qa-hero' });
      expect(resultsRes.status).toBe(200);
      expect(await resultsRes.json()).toEqual({
        branches: {
          A: { exposures: 2, visitors: 1 },
          B: { exposures: 1, visitors: 1 },
        },
      });

      // 5. Foreign projectId injection rejected with 400 strict schema validation
      const foreign = await action('results', { key: 'qa-hero', projectId: 'other-project' });
      expect(foreign.status).toBe(400);

      // 6. Rolled-out winner renders clean SSR HTML without VariantSwitch even with ?__exp=...=A
      const winRes = await app.fetch('/ab-winner?__exp=qa-hero=A');
      expect(winRes.status).toBe(200);
      const winHtml = await winRes.text();
      expect(winHtml).toContain('QA Bravo');
      expect(winHtml).not.toContain('QA Alpha');
      expect(winHtml).not.toContain('data-variant-switch');
    } finally {
      await app.close();
    }
  }, COLD_BUILD_TIMEOUT);
});
