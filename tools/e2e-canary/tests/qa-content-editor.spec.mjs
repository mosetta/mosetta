import { expect, test } from '@playwright/test';
import { signInWithWorkOs } from '../lib/auth.mjs';
import { createSiteInCabinet, retireSiteInCabinet, waitForVpsFixture } from '../lib/cabinet.mjs';
import { loadCanaryEnv, requireAccount, uniqueSubdomain } from '../lib/env.mjs';
import { waitForCanvasReady, waitForDraftSaved } from '../lib/workbench.mjs';

test('Zone 1 content, nested routes, Move, Canvas viewports/picker, CAS conflict, and SSR rollback', async ({ browser }) => {
  const env = loadCanaryEnv();
  test.skip(!['stage', 'stage-vps'].includes(env.target), 'Dedicated staging projects only');
  const owner = requireAccount(env.owner, 'owner');
  const site = uniqueSubdomain('e2e-qa1');
  const ownerCtx = await browser.newContext({ storageState: owner.hasE2eSignIn ? undefined : (owner.storageState || undefined), viewport: { width: 1440, height: 960 } });
  const anonCtx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await ownerCtx.newPage();
  const anonPage = await anonCtx.newPage();

  let contentActionPrefix = null;
  page.on('request', (req) => {
    const match = req.url().match(/^(https:\/\/[^/]+\/api\/server-action\/@mosetta\/editor@[^/]+\/content\/server\/)/);
    if (match) contentActionPrefix = match[1];
  });

  const callContent = (action, input) => page.evaluate(async ({ prefix, act, body }) => {
    const res = await fetch(`${prefix}${act}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json error */ }
    return { status: res.status, json, text };
  }, { prefix: contentActionPrefix, act: action, body: input });

  await signInWithWorkOs(page, env, owner);

  await test.step('@ui:platform.shell.stable-header verify Cabinet header stays stable without overflow', async () => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);
    await expect(page.locator('.cab-who:not(.cab-who--skeleton)')).toBeVisible();
  });

  const { origin } = await createSiteInCabinet(page, env, site, { retireLeftovers: false });
  try {
    await waitForVpsFixture(page, env, origin);

    await test.step('@ui:workbench.shell.home-and-routes @action:editor.content.project-config @action:editor.content.prefab-trees @action:editor.content.refresh-live-site navigate Workbench routes and verify config/prefab endpoints', async () => {
      await page.goto(`${origin}/workbench`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('workbench-home')).toBeVisible({ timeout: 45_000 });
      await page.getByTestId('workbench-nav-pages').click();
      await expect(page.getByTestId('pages-panel')).toBeVisible({ timeout: 30_000 });
      await expect.poll(() => contentActionPrefix, { timeout: 15_000 }).not.toBeNull();

      const cfg = await callContent('projectConfig', {});
      expect(cfg.status).toBe(200);
      const prefabs = await callContent('prefabTrees', { names: ['theme'] });
      expect(prefabs.status).toBe(200);

      await page.getByTestId('pages-panel-refresh-site').click();
      await expect(page.getByTestId('pages-panel-refreshed')).toBeVisible({ timeout: 15_000 });
    });

    await test.step('@ui:workbench.pages.tree-revisions-and-publish @action:editor.content.move-page create nested route, verify folder tree, and rename via Move', async () => {
      await page.getByTestId('pages-panel-create').click();
      await page.getByTestId('pages-create-input').fill('/docs/guides/deep/item');
      await page.getByTestId('pages-create-submit').click();
      await waitForCanvasReady(page);
      await waitForDraftSaved(page);

      await page.goto(`${origin}/workbench/pages`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('pages-panel')).toBeVisible({ timeout: 30_000 });
      const row = page.locator('[data-test-id="pages-route"][data-page="docsGuidesDeepItem"]');
      await expect(row).toHaveAttribute('data-depth', '3');

      await row.getByTestId('pages-route-move').click();
      await expect(page.getByTestId('pages-move-name')).toBeVisible();
      await page.getByTestId('pages-move-name').fill('movedDeepItem');
      const confirm = page.getByTestId('pages-move-confirm');
      await expect(confirm).toBeEnabled({ timeout: 15_000 });
      await confirm.click();
      await expect(page.getByTestId('pages-move-modal')).toBeHidden({ timeout: 15_000 });
      await expect(page.locator('[data-test-id="pages-route"][data-page="movedDeepItem"]')).toBeVisible({ timeout: 15_000 });
      await expect(row).toHaveCount(0);
    });

    await test.step('@ui:workbench.canvas.block-picker-insert @ui:workbench.canvas.viewport-presets insert blocks via modal with Recent 5 and check all 4 viewports', async () => {
      await page.locator('[data-test-id="pages-route"][data-page="movedDeepItem"]').getByTestId('pages-route-edit').click();
      await waitForCanvasReady(page);

      const addBtn = page.locator('[data-test-id="inspector-add-after-button"], [data-test-id="inspector-add-child-after-button"]').first();
      await addBtn.click();
      const picker = page.getByTestId('canvas-insert-popover');
      await expect(picker).toBeVisible();
      await picker.getByTestId('block-picker-search').fill('text');
      await picker.locator('[data-test-id="palette-item-row"][data-component*="text"]').first().click();
      await expect(picker).toBeHidden();
      await waitForDraftSaved(page);

      // Reopen picker to verify Recently added section appears.
      await addBtn.click();
      await expect(picker).toBeVisible();
      await expect(picker.getByTestId('tile-insert-recent')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(picker).toBeHidden();

      for (const vp of ['desktop', 'tablet', 'mobile', 'responsive']) {
        const btn = page.locator(`[data-test-id="canvas-viewport-preset"][data-viewport="${vp}"]`).filter({ visible: true });
        await expect(btn).toBeVisible();
        await btn.click();
        await expect(btn).toHaveAttribute('aria-checked', 'true');
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
        expect(overflow, `viewport ${vp} horizontal overflow`).toBe(false);
      }
      await page.locator('[data-test-id="canvas-viewport-preset"][data-viewport="desktop"]').filter({ visible: true }).click();
    });

    await test.step('@ui:workbench.canvas.conflict-resolution @action:editor.content.create-page-draft @action:editor.content.load-page-draft @action:editor.content.fork-page-draft verify CAS conflict, fork/discard, XSS-safe SSR, ETag/304, and rollback', async () => {
      const list1 = await callContent('listPages', { kind: 'pages' });
      const entry = (list1.json?.pages ?? []).find((p) => p.name === 'movedDeepItem');
      expect(entry).toBeTruthy();
      const draftId = entry.drafts[0].id;

      const loaded = await callContent('loadPageDraft', { name: 'movedDeepItem', draftId, kind: 'pages' });
      expect(loaded.status).toBe(200);
      const doc = loaded.json.draft.doc;
      const currentSeq = typeof doc.seq === 'number' ? doc.seq : 0;

      // Stale seq save must be refused with CONFLICT (CAS guard).
      const staleSave = await callContent('savePageDraft', {
        target: loaded.json.target,
        name: 'movedDeepItem',
        draftId,
        kind: 'pages',
        page: { ...doc, seq: currentSeq },
      });
      expect(staleSave.json?.code).toBe('CONFLICT');

      // Save an XSS/Unicode title with incremented monotonic seq and publish v1.
      const xssTitle = '<script>window.__qa1Xss=1</script> "Тест" & \'quotes\'';
      const save1 = await callContent('savePageDraft', {
        target: loaded.json.target,
        name: 'movedDeepItem',
        draftId,
        kind: 'pages',
        page: { ...doc, seq: currentSeq + 1, meta: { ...(doc.meta ?? {}), title: xssTitle } },
      });
      expect(save1.json?.ok).toBe(true);

      // Fork the draft and discard the fork cleanly.
      const forked = await callContent('forkPageDraft', {
        target: loaded.json.target,
        name: 'movedDeepItem',
        kind: 'pages',
        page: doc,
      });
      expect(forked.json?.ok).toBe(true);
      const discarded = await callContent('discardPageDraft', {
        target: forked.json.target,
        name: 'movedDeepItem',
        draftId: forked.json.draftId,
        kind: 'pages',
      });
      expect(discarded.json?.ok).toBe(true);

      // Stale expectedDraftSeq on publishPage must be refused with CONFLICT.
      const stalePub = await callContent('publishPage', {
        target: loaded.json.target,
        name: 'movedDeepItem',
        draftId,
        kind: 'pages',
        expectedDraftSeq: 1,
      });
      expect(stalePub.json?.code).toBe('CONFLICT');

      // Publish v1 cleanly.
      const listBeforePub = await callContent('listPages', { kind: 'pages' });
      const latestTarget = (listBeforePub.json?.pages ?? []).find((p) => p.name === 'movedDeepItem').target;
      const pub1 = await callContent('publishPage', {
        target: latestTarget,
        name: 'movedDeepItem',
        draftId,
        kind: 'pages',
        title: 'v1',
      });
      expect(pub1.json).toEqual({ ok: true, live: 1 });

      // Verify SSR HTML escaping, 0 Suspense fallback shells, ETag/304, and clean hydration.
      const ssr1 = await fetch(`${origin}/docs/guides/deep/item`);
      expect(ssr1.status).toBe(200);
      const html1 = await ssr1.text();
      expect(html1).not.toContain('<!--$!-->');
      expect(html1).not.toContain('<script>window.__qa1Xss=1</script>');
      const etag = ssr1.headers.get('etag');
      expect(etag).toBeTruthy();
      const ssr304 = await fetch(`${origin}/docs/guides/deep/item`, { headers: { 'if-none-match': etag } });
      expect(ssr304.status).toBe(304);
      await ssr304.body?.cancel();

      const anonErrs = [];
      anonPage.on('pageerror', (e) => anonErrs.push(String(e)));
      await anonPage.goto(`${origin}/docs/guides/deep/item`, { waitUntil: 'networkidle' });
      expect(await anonPage.evaluate(() => Boolean(window.__qa1Xss))).toBe(false);
      expect(anonErrs).toEqual([]);

      // Create v2 draft from rev 1 (verifying createPageDraft), publish v2, then roll back to rev 1.
      const listV1 = await callContent('listPages', { kind: 'pages' });
      const targetV1 = (listV1.json?.pages ?? []).find((p) => p.name === 'movedDeepItem').target;
      const d2 = await callContent('createPageDraft', { target: targetV1, name: 'movedDeepItem', fromRev: 1, kind: 'pages' });
      expect(d2.json?.ok).toBe(true);
      const pub2 = await callContent('publishPage', { target: d2.json.target, name: 'movedDeepItem', draftId: d2.json.draftId, kind: 'pages', title: 'v2' });
      expect(pub2.json).toEqual({ ok: true, live: 2 });

      const listV2 = await callContent('listPages', { kind: 'pages' });
      const targetV2 = (listV2.json?.pages ?? []).find((p) => p.name === 'movedDeepItem').target;
      const dRb = await callContent('createPageDraft', { target: targetV2, name: 'movedDeepItem', fromRev: 1, kind: 'pages' });
      const pub3 = await callContent('publishPage', { target: dRb.json.target, name: 'movedDeepItem', draftId: dRb.json.draftId, kind: 'pages', title: 'rollback to v1' });
      expect(pub3.json).toEqual({ ok: true, live: 3 });
    });
  } finally {
    expect(await retireSiteInCabinet(page, env, site)).toBe(true);
    await Promise.allSettled([ownerCtx.close(), anonCtx.close()]);
  }
});
