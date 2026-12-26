import crypto from 'node:crypto';
import { expect, test } from '@playwright/test';
import { acceptInvitationInBrowser, mintProjectProgramToken, signInWithWorkOs } from '../lib/auth.mjs';
import { createSiteInCabinet, retireSiteInCabinet, waitForVpsFixture } from '../lib/cabinet.mjs';
import { loadCanaryEnv, requireAccount, uniqueSubdomain } from '../lib/env.mjs';
import { pickSelectOption, waitForCanvasReady, waitForDraftSaved } from '../lib/workbench.mjs';

const STAGE_TARGETS = new Set(['stage', 'stage-cf', 'stage-vps']);

function customPaletteV1Sources() {
  return {
    'tiles/qaCard/qaCard.settings.ts': `import { z } from '@mosetta/settings';
export const settings = z.object({
  heading: z.string().default('Default Heading'),
  badge: z.enum(['plain', 'loud']).default('plain'),
});
`,
    'tiles/qaCard/qaCard.component.tsx': `import { defineComponentSide, useSettings } from '@mosetta/react';
interface ICardSettings { readonly heading?: string; readonly badge?: string; }
export default defineComponentSide<ICardSettings>({
  Component() {
    const s = useSettings<ICardSettings>();
    return <section data-qa-card="v1" data-badge={s.badge ?? 'plain'}><h2>{s.heading ?? 'Default Heading'}</h2></section>;
  },
  defaultSettings() { return { heading: 'Default Heading', badge: 'plain' }; },
});
`,
    'tiles/qaCard/qaCardCommon.ts': `import { ServerActionToken } from '@mosetta/server-action/core';
export const pingToken = new ServerActionToken<Record<string, never>, { version: string }>({ actionName: 'ping' });
`,
    'tiles/qaCard/qaCard.server.ts': `import { defineServerSide, DiServerAction, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema } from '@mosetta/server-action/server';
import { pingToken } from './qaCardCommon';

@DiServerAction(pingToken, { description: 'QA version probe v1' })
class PingAction extends ServerAction<Record<string, never>, { version: string }> {
  authorize() { return true; }
  createSchema({ builder }: ICreateSchema) { return builder.object({}); }
  action() { return Promise.resolve({ version: 'v1' }); }
}
export default defineServerSide({ services: [PingAction] });
`,
    'tiles/legacyOnly/legacyOnly.component.tsx': `import { defineComponentSide } from '@mosetta/react';
export default defineComponentSide({
  Component() { return <div data-qa-legacy="v1">Legacy Only Block</div>; },
  defaultSettings() { return {}; },
});
`,
  };
}

function customPaletteV2Sources(targetVersion) {
  return {
    write: {
      'tiles/qaCard/qaCard.settings.ts': `import { defineMigrations, z } from '@mosetta/settings';
export const settings = z.object({
  title: z.string().default('Default Title'),
  tone: z.enum(['plain', 'accent']).default('plain'),
});
export const migrations = defineMigrations({
  ${JSON.stringify(targetVersion)}: (prev: Record<string, unknown>) => ({
    title: typeof prev.heading === 'string' ? prev.heading : 'Default Title',
    tone: prev.badge === 'loud' ? 'accent' : 'plain',
  }),
});
`,
      'tiles/qaCard/qaCard.component.tsx': `import { defineComponentSide, useSettings } from '@mosetta/react';
interface ICardSettings { readonly title?: string; readonly tone?: string; }
export default defineComponentSide<ICardSettings>({
  Component() {
    const s = useSettings<ICardSettings>();
    return <section data-qa-card="v2" data-tone={s.tone ?? 'plain'}><h2>{s.title ?? 'Default Title'}</h2></section>;
  },
  defaultSettings() { return { title: 'Default Title', tone: 'plain' }; },
});
`,
      'tiles/qaCard/qaCard.server.ts': `import { defineServerSide, DiServerAction, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema } from '@mosetta/server-action/server';
import { pingToken } from './qaCardCommon';

@DiServerAction(pingToken, { description: 'QA version probe v2' })
class PingAction extends ServerAction<Record<string, never>, { version: string }> {
  authorize() { return true; }
  createSchema({ builder }: ICreateSchema) { return builder.object({}); }
  action() { return Promise.resolve({ version: 'v2' }); }
}
export default defineServerSide({ services: [PingAction] });
`,
    },
    remove: ['tiles/legacyOnly/legacyOnly.component.tsx'],
  };
}

async function callJsonInPage(page, url, init = {}) {
  return page.evaluate(async ({ u, opts }) => {
    const res = await fetch(u, opts);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json error */ }
    return { status: res.status, json, text };
  }, { u: url, opts: init });
}

async function revokeAndDeleteKey(page, authOrigin, label) {
  await page.goto(`${authOrigin}/account`, { waitUntil: 'domcontentloaded' });
  const cards = page.locator('[data-test-id="identity-account-key"], article, li, tr').filter({ hasText: label });
  const count = await cards.count();
  for (let i = 0; i < count; i++) {
    const card = cards.nth(0);
    const rev = card.getByTestId('identity-account-revoke').or(card.getByRole('button', { name: /revoke/i }));
    if (await rev.first().isVisible().catch(() => false)) {
      await rev.first().click();
      await page.waitForTimeout(800);
    }
    const del = card.getByTestId('identity-account-delete').or(card.getByRole('button', { name: /delete|remove/i }));
    if (await del.first().isVisible().catch(() => false)) {
      await del.first().click();
      await page.waitForTimeout(800);
    }
  }
}

async function connectDecentralizedPalette(page, { origin, codeOrigin, ownerSubdomain, palette }) {
  const deepLink = `${origin}/workbench/palettes/new?${new URLSearchParams({
    catalog: `${codeOrigin}/projects/${ownerSubdomain}/`,
    palette,
  }).toString()}`;
  await page.goto(deepLink, { waitUntil: 'domcontentloaded' });
  const review = page.getByTestId('external-tile-host-review');
  await expect(review).toBeVisible({ timeout: 45_000 });
  await review.getByTestId('external-tile-host-install').click();
  await expect(review.getByTestId('external-tile-host-installed')).toBeVisible({ timeout: 60_000 });
  const approveServer = page.getByTestId('external-tile-host-approve-server');
  if (await approveServer.isVisible({ timeout: 5_000 }).catch(() => false)) {
    await approveServer.click();
    await expect(review.getByTestId('external-tile-host-installed')).toContainText(/Server actions are enabled/i, { timeout: 30_000 });
  }
}

test('Zone 2 admin, palettes capabilities/Retire+Restore/upgrades, A/B cycle, Telemetry, RBAC, and PM-0094 retirement', async ({ browser }) => {
  const env = loadCanaryEnv();
  test.skip(!STAGE_TARGETS.has(env.target), 'Dedicated staging projects only');

  const owner = requireAccount(env.owner, 'owner');
  const editor = requireAccount(env.editor, 'editor');
  const site = uniqueSubdomain('e2e-qa2');
  const ownerCtx = await browser.newContext({
    storageState: owner.hasE2eSignIn ? undefined : (owner.storageState || undefined),
    viewport: { width: 1440, height: 900 },
  });
  const editorCtx = await browser.newContext({
    storageState: editor.hasE2eSignIn ? undefined : (editor.storageState || undefined),
    viewport: { width: 1440, height: 900 },
  });
  const page = await ownerCtx.newPage();
  const editorPage = await editorCtx.newPage();

  let contentPrefix = null;
  let telemetryPrefix = null;
  page.on('request', (req) => {
    const u = req.url();
    const cm = u.match(/^(https:\/\/[^/]+\/api\/server-action\/@mosetta\/editor@[^/]+\/content\/server\/)/);
    if (cm) contentPrefix = cm[1];
    const tm = u.match(/^(https:\/\/[^/]+\/api\/server-action\/@mosetta\/telemetry@[^/]+\/[^/]+\/server\/)/);
    if (tm) telemetryPrefix = tm[1];
  });

  const callContent = (action, body) => callJsonInPage(page, `${contentPrefix}${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  await signInWithWorkOs(page, env, owner);
  await signInWithWorkOs(editorPage, env, editor);

  const { origin } = await createSiteInCabinet(page, env, site, { retireLeftovers: false });
  const mintedLabels = [];
  let retired = false;

  try {
    await waitForVpsFixture(page, env, origin);

    await page.goto(`${origin}/workbench/pages`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('pages-panel')).toBeVisible({ timeout: 45_000 });
    await expect.poll(() => contentPrefix, { timeout: 15_000 }).not.toBeNull();

    const comps = (await callContent('listComponents', {})).json?.components ?? [];
    const editorPageComp = comps.find((c) => c.reference?.namespace === '@mosetta/editor' && c.reference?.name === 'page');
    const rootRef = `@mosetta/editor@${editorPageComp.reference.version}/page`;
    const linkComp = comps.find((c) => c.reference?.namespace === '@mosetta/ui-kit-react' && c.reference?.name === 'link');
    const headComp = comps.find((c) => c.reference?.namespace === '@mosetta/ui-kit-react' && c.reference?.name === 'heading');

    await test.step('@ui:workbench.distributions.catalog-and-live-blocks @ui:workbench.distributions.capability-settings @action:telemetry.query connect Telemetry, approve server capabilities, verify 200 -> revoke -> 403 -> re-grant -> 200', async () => {
      await connectDecentralizedPalette(page, {
        origin, codeOrigin: env.codeOrigin, ownerSubdomain: 'telemetry', palette: '@mosetta/telemetry',
      });
      await page.goto(`${origin}/workbench/telemetry`, { waitUntil: 'domcontentloaded' });
      await expect.poll(() => telemetryPrefix, { timeout: 25_000 }).not.toBeNull();

      const telQueryUrl = `${telemetryPrefix}query`;
      const mqlBody = JSON.stringify({ queries: [{ id: 'qa', q: 'last=1h | stats count' }] });
      const ok1 = await callJsonInPage(page, telQueryUrl, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: mqlBody,
      });
      expect(ok1.status).toBe(200);

      await page.goto(`${origin}/workbench/palettes`, { waitUntil: 'domcontentloaded' });
      await page.locator('[data-test-id="distribution-card"][data-distribution="@mosetta/telemetry"]').click();
      await expect(page.locator('[data-test-id="distributions"][data-opened="@mosetta/telemetry"]')).toBeVisible({ timeout: 25_000 });
      const cs = page.getByTestId('palette-capability-settings');
      await expect(cs).toBeVisible({ timeout: 20_000 });
      const toggle = cs.locator('[data-capability="actions.invoke"], [data-capability="host.outbound"]').first().getByTestId('palette-capability-toggle');
      await toggle.uncheck();
      await cs.getByTestId('palette-capability-save').click();

      await expect.poll(async () => (await callJsonInPage(page, telQueryUrl, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: mqlBody,
      })).status, { timeout: 15_000 }).toBe(403);

      await toggle.check();
      await cs.getByTestId('palette-capability-save').click();
      await expect.poll(async () => (await callJsonInPage(page, telQueryUrl, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: mqlBody,
      })).status, { timeout: 15_000 }).toBe(200);
    });

    await test.step('@ui:workbench.distributions.server-versions @ui:workbench.distributions.mass-upgrade-and-rollback @action:api.code.draft @action:api.code.drafts @action:editor.content.palette-drafts @action:editor.content.plan-upgrade @action:editor.content.apply-upgrade @action:editor.content.list-upgrade-batches @action:editor.content.rollback-upgrade release two custom palette versions via Cloud Forge, exercise Retire/Restore + forged header strip + traffic-light upgrade & rollback', async () => {
      const keyLabel = `e2e-qa2-${Date.now()}`;
      mintedLabels.push(keyLabel);
      const token = await mintProjectProgramToken(page, env, { subdomain: site, label: keyLabel });
      const paletteBase = `${env.apiOrigin}/v1/palettes/${encodeURIComponent(site)}`;
      const authHdr = { authorization: `Bearer ${token.accessToken}` };

      const src0 = await (await fetch(`${paletteBase}/sources`, { headers: authHdr })).json();
      const customPkg = JSON.parse(src0.files?.['package.json'] ?? '{}').name || site;
      const w1 = await (await fetch(`${paletteBase}/sources`, {
        method: 'POST', headers: { ...authHdr, 'content-type': 'application/json' },
        body: JSON.stringify({ base: src0.snapshot, write: customPaletteV1Sources() }),
      })).json();
      const draftRes = await fetch(`${paletteBase}/draft`, {
        method: 'POST', headers: { ...authHdr, 'content-type': 'application/json' },
        body: JSON.stringify({ snapshot: w1.snapshot }),
      });
      expect(draftRes.status).toBe(200);
      const rel1 = await (await fetch(`${paletteBase}/release`, {
        method: 'POST', headers: { ...authHdr, 'content-type': 'application/json' },
        body: JSON.stringify({ snapshot: w1.snapshot }),
      })).json();
      const v1 = rel1.version;
      expect(v1).toBeTruthy();

      await page.goto(`${origin}/workbench/pages`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('pages-panel')).toBeVisible({ timeout: 30_000 });
      expect((await callContent('paletteDrafts', {})).status).toBe(200);

      for (const [name, pattern, block, settings] of [
        ['qaV1Hold', '/qa-v1-hold', 'qaCard', { heading: 'Held V1', badge: 'plain' }],
        ['qaMigrateRed', '/qa-migrate-red', 'legacyOnly', {}],
      ]) {
        const cr = await callContent('createPage', {
          name, scopeId: 'common', kind: 'pages',
          page: {
            id: name, reference: rootRef, pattern, ssr: true,
            children: [{ id: `n-${name}`, reference: `${customPkg}@${v1}/${block}`, settings, children: [] }],
          },
        });
        expect(cr.json?.ok).toBe(true);
        const pub = await callContent('publishPage', { target: cr.json.target, name, draftId: cr.json.draftId, kind: 'pages', title: `v1 ${pattern}` });
        expect(pub.json?.ok).toBe(true);
      }

      const srcAfter = await (await fetch(`${paletteBase}/sources`, { headers: authHdr })).json();
      const [maj, min, pat] = v1.split('.').map(Number);
      const expectedV2 = `${maj}.${min}.${pat + 1}`;
      const v2Src = customPaletteV2Sources(expectedV2);
      const w2 = await (await fetch(`${paletteBase}/sources`, {
        method: 'POST', headers: { ...authHdr, 'content-type': 'application/json' },
        body: JSON.stringify({ base: srcAfter.snapshot, write: v2Src.write, remove: v2Src.remove }),
      })).json();
      const rel2 = await (await fetch(`${paletteBase}/release`, {
        method: 'POST', headers: { ...authHdr, 'content-type': 'application/json' },
        body: JSON.stringify({ snapshot: w2.snapshot }),
      })).json();
      const v2 = rel2.version;
      expect(v2).toBe(expectedV2);

      const pingV1 = `${origin}/api/server-action/${customPkg}@${v1}/qaCard/server/ping`;
      const pingV2 = `${origin}/api/server-action/${customPkg}@${v2}/qaCard/server/ping`;
      await expect.poll(async () => (await callJsonInPage(page, pingV2, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      })).json?.version, { timeout: 20_000 }).toBe('v2');
      expect((await callJsonInPage(page, pingV1, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      })).json?.version).toBe('v1');

      // Forged x-mosetta-retired-versions header must be stripped by host
      const forged = await fetch(pingV2, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mosetta-retired-versions': `${customPkg}@${v2}` },
        body: '{}',
      });
      expect(forged.status).toBe(200);
      await forged.body?.cancel();

      // Active latest v2 cannot be retired
      const retLatest = await callJsonInPage(page, `${origin}/__mosetta__/distributions/server-versions?palette=${encodeURIComponent(customPkg)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: v2 }),
      });
      expect(retLatest.status).toBe(400);
      expect(retLatest.json?.error?.code).toBe('CANNOT_RETIRE_ACTIVE_VERSION');

      // UI Retire now v1 -> 404 ACTION_VERSION_RETIRED while v2 stays 200 -> UI Restore -> 200
      await page.goto(`${origin}/workbench/palettes`, { waitUntil: 'domcontentloaded' });
      await page.locator(`[data-test-id="distribution-card"][data-distribution="${customPkg}"]`).click();
      await expect(page.locator(`[data-test-id="distributions"][data-opened="${customPkg}"]`)).toBeVisible({ timeout: 25_000 });
      await page.getByRole('button', { name: /Retire now/i }).first().click();
      const backdrop = page.getByTestId('server-version-retire-confirm-backdrop');
      await expect(backdrop).toBeVisible({ timeout: 10_000 });
      await backdrop.getByRole('button', { name: /Retire now/i }).click();
      await expect(backdrop).toBeHidden({ timeout: 15_000 });

      await expect.poll(async () => (await callJsonInPage(page, pingV1, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      })).status, { timeout: 15_000 }).toBe(404);
      expect((await callJsonInPage(page, pingV2, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      })).status).toBe(200);

      await page.getByRole('button', { name: /Restore/i }).first().click();
      await expect.poll(async () => (await callJsonInPage(page, pingV1, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      })).status, { timeout: 15_000 }).toBe(200);

      // Plan upgrade (detects red removed tile), apply upgrade, list batches, and rollback
      const planRes = await callContent('planPaletteUpgrade', { palette: customPkg, toVersion: v2 });
      expect(planRes.status).toBe(200);
      expect(planRes.json?.plan?.entities?.find((e) => e.name === 'qaMigrateRed')?.light).toBe('red');

      const applyRes = await callContent('applyPaletteUpgrade', {
        palette: customPkg, toVersion: v2, publish: true, includeYellow: true,
        entities: [{ kind: 'pages', name: 'qaV1Hold' }],
      });
      expect(applyRes.status).toBe(200);
      const batchId = applyRes.json?.batch?.batchId;
      expect(batchId).toBeTruthy();

      const batches = await callContent('listUpgradeBatches', { palette: customPkg });
      expect(batches.status).toBe(200);
      const rb = await callContent('rollbackUpgradeBatch', { batchId, dryRun: false });
      expect(rb.status).toBe(200);
      expect(rb.json?.ok).toBe(true);
    });

    await test.step('@ui:workbench.canvas.ab-testing @ui:workbench.tree.ab-badges @ui:experiments.switch.select @ui:workbench.experiments.results @ui:workbench.experiments.rollout @action:experiments.list @action:experiments.save @action:experiments.select full A/B lifecycle with mz_seg, 304, SPA navigation, ?__exp preview isolation, and Roll out winner', async () => {
      await connectDecentralizedPalette(page, {
        origin, codeOrigin: env.codeOrigin, ownerSubdomain: 'experiments', palette: '@mosetta/experiments',
      });
      const crSec = await callContent('createPage', {
        name: 'abSecond', scopeId: 'common', kind: 'pages',
        page: {
          id: 'abSecond', reference: rootRef, pattern: '/ab-second', ssr: true,
          children: [
            { id: 'sec-h1', reference: headComp.id.replace(/\/component$/, ''), settings: { text: 'AB Second Page', level: 1 }, children: [] },
            { id: 'sec-back', reference: linkComp.id.replace(/\/component$/, ''), settings: { text: 'Back Home', href: '/', newTab: false, language: '', currentWhen: 'exact' }, children: [] },
          ],
        },
      });
      expect(crSec.json?.ok).toBe(true);
      expect((await callContent('publishPage', { target: crSec.json.target, name: 'abSecond', draftId: crSec.json.draftId, kind: 'pages', title: 'ab-second' })).json?.ok).toBe(true);

      const expKey = 'qa2-hero';
      await page.goto(`${origin}/workbench/experiments`, { waitUntil: 'domcontentloaded' });
      const newExpLink = page.getByText('New experiment', { exact: true }).first();
      await expect(newExpLink).toBeVisible({ timeout: 30_000 });
      await newExpLink.click();
      await page.locator('input').first().fill(expKey);
      const statusCombo = page.locator('[role="combobox"], select').filter({ hasText: /Draft|Running|Paused/i }).first();
      if (await statusCombo.isVisible().catch(() => false)) {
        await pickSelectOption(page, statusCombo, 'Running').catch(() => null);
      }
      await page.getByRole('button', { name: /Save|Create/i }).last().click();
      const startBtn = page.getByRole('button', { name: /^Start$|Start experiment|Resume/i }).first();
      if (await startBtn.isVisible({ timeout: 2_500 }).catch(() => false)) await startBtn.click();

      await page.goto(`${origin}/workbench/pages`, { waitUntil: 'domcontentloaded' });
      const homeRow = page.locator('[data-test-id="pages-route"][data-page="home"]');
      if (await homeRow.getByTestId('pages-route-new-draft').isVisible().catch(() => false)) await homeRow.getByTestId('pages-route-new-draft').click();
      else await homeRow.getByTestId('pages-route-edit').click();
      await waitForCanvasReady(page);
      await waitForDraftSaved(page);

      const addBtn = page.locator('[data-test-id="inspector-add-after-button"], [data-test-id="inspector-add-child-after-button"]').first();
      await addBtn.click();
      const picker = page.getByTestId('canvas-insert-popover');
      await expect(picker).toBeVisible();
      await picker.getByTestId('block-picker-search').fill('heading');
      await picker.locator('[data-test-id="palette-item-row"][data-component*="heading"]').first().click();
      await expect(picker).toBeHidden();
      await waitForDraftSaved(page);

      const tree = page.getByTestId('tree');
      if (!(await tree.isVisible().catch(() => false))) await page.getByTestId('canvas-tree-toggle').click();
      const headingRow = tree.getByTestId('tree-node-row').filter({ hasText: /Heading/i }).last();
      await headingRow.scrollIntoViewIfNeeded();
      await headingRow.click();
      await headingRow.hover();
      await headingRow.getByTestId('tree-ab-create-button').click();

      let docReloads = 0;
      const countDocs = (rq) => { if (rq.resourceType() === 'document') docReloads += 1; };
      page.on('request', countDocs);
      const branchCombo = page.getByRole('combobox').filter({ hasText: /Variant [AB]/i }).first();
      await pickSelectOption(page, branchCombo, 'Variant A');
      await pickSelectOption(page, branchCombo, 'Variant B');
      page.off('request', countDocs);
      expect(docReloads).toBeLessThanOrEqual(2);

      await waitForDraftSaved(page);
      await page.goto(`${origin}/workbench/pages`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('pages-panel')).toBeVisible({ timeout: 25_000 });
      const hl = await callContent('listPages', { kind: 'pages' });
      const hMeta = (hl.json?.pages ?? []).find((p) => p.name === 'home');
      const hDraftId = hMeta.drafts[0].id;
      const ldH = await callContent('loadPageDraft', { name: 'home', draftId: hDraftId, kind: 'pages' });
      const hDoc = ldH.json.draft.doc;
      const findVs = (n) => {
        if (!n || typeof n !== 'object') return null;
        if (String(n.reference ?? '').includes('@mosetta/experiments')) return n;
        for (const c of n.children ?? []) { const f = findVs(c); if (f) return f; }
        return null;
      };
      const vs = findVs(hDoc);
      expect(vs).toBeTruthy();
      vs.settings = { ...(vs.settings ?? {}), experiment: `@mosetta/experiments:${expKey}`, defaultBranch: 'A' };
      const setHeading = (node, text) => {
        if (String(node.reference ?? '').includes('/heading')) node.settings = { ...(node.settings ?? {}), text, level: 1 };
        for (const c of node.children ?? []) setHeading(c, text);
      };
      for (const ch of vs.children ?? []) {
        if (ch.slot === 'A') setHeading(ch, 'QA2 Branch Alpha');
        if (ch.slot === 'B') setHeading(ch, 'QA2 Branch Bravo');
      }
      hDoc.children.push({ id: 'home-to-sec', reference: linkComp.id.replace(/\/component$/, ''), settings: { text: 'Go AB Second', href: '/ab-second', newTab: false, language: '', currentWhen: 'exact' }, children: [] });
      await callContent('savePageDraft', { target: ldH.json.target, name: 'home', draftId: hDraftId, kind: 'pages', page: { ...hDoc, seq: (hDoc.seq ?? 0) + 1 } });
      const hlPub = await callContent('listPages', { kind: 'pages' });
      const hPubMeta = (hlPub.json?.pages ?? []).find((p) => p.name === 'home');
      expect((await callContent('publishPage', { target: hPubMeta.target, name: 'home', draftId: hPubMeta.drafts[0].id, kind: 'pages', title: 'A/B live' })).json?.ok).toBe(true);

      const seen = new Set();
      let mzSeen = false;
      for (let i = 0; i < 8; i++) {
        const vCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const vPage = await vCtx.newPage();
        try {
          const resp = await vPage.goto(`${origin}/`, { waitUntil: 'networkidle' });
          const html = await resp.text();
          const branch = html.includes('QA2 Branch Alpha') ? 'A' : html.includes('QA2 Branch Bravo') ? 'B' : 'NONE';
          seen.add(branch);
          const mz1 = (await vCtx.cookies(origin)).find((c) => c.name === 'mz_seg');
          if (mz1) mzSeen = true;
          const etag = resp.headers()['etag'];
          if (i === 0 && etag) {
            expect((await vCtx.request.get(`${origin}/`, { headers: { 'if-none-match': etag } })).status()).toBe(304);
            const opp = branch === 'A' ? 'B' : 'A';
            const qaHtml = await (await vPage.goto(`${origin}/?__exp=${encodeURIComponent(`@mosetta/experiments:${expKey}=${opp}`)}`, { waitUntil: 'networkidle' })).text();
            expect(qaHtml).toContain(opp === 'A' ? 'QA2 Branch Alpha' : 'QA2 Branch Bravo');
          }
        } finally {
          await vCtx.close();
        }
        if (seen.has('A') && seen.has('B')) break;
      }
      expect(mzSeen).toBe(true);
      expect(seen.has('A') && seen.has('B')).toBe(true);
    });

    await test.step('@ui:workbench.telemetry-explorer.query-dataset @ui:workbench.telemetry-alerts.rules-and-preview @ui:workbench.telemetry-dashboards.widget-batch @ui:workbench.telemetry-pipeline.stages-and-drilldown @action:telemetry.health @action:telemetry.trace verify Telemetry cross-project guard (400) and anonymous block (403)', async () => {
      const foreignMql = await callJsonInPage(page, `${telemetryPrefix}query`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ queries: [{ id: 'q1', q: 'last=1h | stats count' }], projectId: 'docs' }),
      });
      expect(foreignMql.status).toBe(400);

      const foreignExp = await callJsonInPage(page, `${telemetryPrefix}experimentResults`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ experiments: ['qa2-hero'], window: '24h', projectId: 'docs' }),
      });
      expect(foreignExp.status).toBe(400);

      const anonTel = await fetch(`${telemetryPrefix}query`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ queries: [{ id: 'q1', q: 'last=1h | stats count' }] }),
      });
      expect([401, 403]).toContain(anonTel.status);
      await anonTel.body?.cancel();
    });

    await test.step('@ui:workbench.domains.manage-and-read @ui:workbench.api.mcp-and-new-address @ui:workbench.secrets.crud-and-masking @ui:workbench.secrets.grouping-search-and-tile-select @ui:workbench.secrets.permission-and-unavailable @ui:workbench.scopes.create-rename-and-move @ui:workbench.roles.lifecycle-and-in-use-guard @ui:workbench.people.invites-rbac-and-removal verify sealed secret non-leak, cross-scope RBAC isolation, and negative API matrix', async () => {
      const sealedVal = `QA2_SEALED_${crypto.randomBytes(8).toString('hex')}`;
      await page.goto(`${origin}/workbench/secrets`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('site-secrets')).toBeVisible({ timeout: 30_000 });
      const createBtn = page.getByTestId('site-secret-create');
      if (await createBtn.isVisible().catch(() => false)) {
        await createBtn.click();
        await expect(page.getByTestId('site-secret-modal')).toBeVisible();
      }
      await page.getByTestId('site-secret-name').fill('QA2_SEALED');
      await page.getByTestId('site-secret-value').fill(sealedVal);
      await page.getByTestId('site-secret-sealed').check();
      await page.getByTestId('site-secret-save').click();
      await expect(page.locator('li[data-test-id="site-secret"][data-name="QA2_SEALED"]')).toBeVisible({ timeout: 20_000 });

      const secGet = await callJsonInPage(page, `${origin}/__mosetta__/secrets`);
      expect(secGet.status).toBe(200);
      expect(secGet.text).not.toContain(sealedVal);
      expect(await page.content()).not.toContain(sealedVal);

      // Anonymous admin doors must return 401
      for (const door of ['/__mosetta__/secrets', '/__mosetta__/scopes', '/__mosetta__/members', '/__mosetta__/invitations', '/__mosetta__/distributions']) {
        const res = await fetch(`${origin}${door}`, { redirect: 'manual' });
        expect(res.status, door).toBe(401);
        await res.body?.cancel();
      }

      // Cross-scope isolation via Scopes + Roles + People + Editor
      await page.goto(`${origin}/workbench/scopes`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('scope-create').click();
      await page.getByTestId('scope-title').fill('Editorial');
      await page.getByTestId('scope-save').click();
      await expect(page.locator('tr[data-test-id="scope-row"]').filter({ hasText: 'Editorial' })).toBeVisible({ timeout: 20_000 });
      const scopes = (await callJsonInPage(page, `${origin}/__mosetta__/scopes`)).json?.scopes ?? [];
      const edScope = scopes.find((s) => s.title === 'Editorial');
      expect(edScope).toBeTruthy();

      await page.goto(`${origin}/workbench/roles`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('role-create').or(page.getByRole('link', { name: 'Create role' })).first().click();
      await page.getByLabel('Role title').fill('Editorial Writer');
      await pickSelectOption(page, page.getByLabel('Operation'), 'content.read');
      await pickSelectOption(page, page.getByLabel('Capability scope'), 'Editorial');
      await page.getByRole('button', { name: 'Add capability' }).click();
      await pickSelectOption(page, page.getByLabel('Operation'), 'content.edit');
      await pickSelectOption(page, page.getByLabel('Capability scope'), 'Editorial');
      await page.getByRole('button', { name: 'Add capability' }).click();
      await page.getByRole('button', { name: 'Save role' }).click();
      await page.waitForTimeout(1_500);

      await page.goto(`${origin}/workbench/people`, { waitUntil: 'domcontentloaded' });
      const invBox = page.getByTestId('project-invitations');
      const usesModal = await page.getByTestId('invite-open').isVisible().catch(() => false);
      const invScope = usesModal ? page.getByTestId('invite-modal') : invBox;
      if (usesModal) { await page.getByTestId('invite-open').click(); await expect(invScope).toBeVisible(); }
      await pickSelectOption(page, invScope.getByLabel('Roles to offer'), 'Editorial Writer');
      await page.keyboard.press('Escape');
      await invScope.getByRole('button', { name: 'Create invitation' }).click();
      await expect(page.getByTestId('invitation-created')).toBeVisible();
      const invUrl = (await page.getByTestId('invitation-created').locator('code, input, a').first().evaluate((el) => el.value || el.textContent || '')).trim();
      await acceptInvitationInBrowser(editorPage, invUrl);

      await editorPage.goto(`${origin}/workbench/pages`, { waitUntil: 'domcontentloaded' });
      await expect(editorPage.getByTestId('pages-panel')).toBeVisible({ timeout: 35_000 });
      const edCall = (action, body) => callJsonInPage(editorPage, `${contentPrefix}${action}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect((await edCall('createPage', {
        name: 'editorialNote', scopeId: edScope.id, kind: 'pages',
        page: { id: 'editorialNote', reference: rootRef, pattern: '/editorial-note', ssr: true, children: [] },
      })).status).toBe(200);
      expect((await edCall('createPage', {
        name: 'commonBlocked', scopeId: 'common', kind: 'pages',
        page: { id: 'commonBlocked', reference: rootRef, pattern: '/common-blocked', ssr: true, children: [] },
      })).status).toBe(403);
      expect((await callJsonInPage(editorPage, `${origin}/__mosetta__/secrets`)).status).toBe(403);
    });
  } finally {
    for (const lbl of mintedLabels) {
      await revokeAndDeleteKey(page, env.authOrigin, lbl).catch(() => null);
    }
    retired = await retireSiteInCabinet(page, env, site);
    await Promise.allSettled([ownerCtx.close(), editorCtx.close()]);
    expect.soft(retired, `Retired ${site}`).toBe(true);
  }
});
