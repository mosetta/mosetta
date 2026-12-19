import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { mintProjectProgramToken, signInWithWorkOs } from '../lib/auth.mjs';
import { createSiteInCabinet, retireSiteInCabinet, waitForVpsFixture } from '../lib/cabinet.mjs';
import { inWorkbenchThemes } from '../lib/contrast.mjs';
import { loadCanaryEnv, SYNTHETIC_PNG, uniqueSubdomain } from '../lib/env.mjs';
import { createMcpClient } from '../lib/mcp.mjs';
import { insertFromBlockPicker, waitForCanvasReady, waitForDraftSaved } from '../lib/workbench.mjs';

async function upload(call, name, bytes) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const { upload: target, ticket } = await call('media_upload_url', {
    name, scopeId: 'common', type: 'image/png', size: bytes.length, sha256,
  });
  const put = await fetch(target.url, { method: target.method || 'PUT', headers: target.headers, body: bytes });
  await put.body?.cancel();
  expect(put.ok).toBe(true);
  return call('complete_media', { ticket });
}

async function makePng(page, width, height, color) {
  const b64 = await page.evaluate(({ w, h, c }) => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(2, 2, Math.max(2, Math.floor(w / 2)), Math.max(2, Math.floor(h / 2)));
    return canvas.toDataURL('image/png').split(',')[1];
  }, { w: width, h: height, c: color });
  return Buffer.from(b64, 'base64');
}

async function seed(page, call) {
  const { blocks } = await call('list_blocks');
  const image = blocks.find((block) => /\/image(?:\/component)?$/.test(block.reference));
  const hero = await upload(call, 'Forest.png', SYNTHETIC_PNG);
  await call('publish_media', { resourceId: hero.resourceId, incarnation: hero.incarnation });
  const lakeBytes = await makePng(page, 8, 8, '#0f172a');
  const lake = await upload(call, 'Lake-View.png', lakeBytes);
  for (const name of ['gallery', 'travel']) {
    await call('create_page', {
      name, scopeId: 'common', pattern: '/' + name, meta: { title: name },
      children: (name === 'gallery' ? [hero, lake, lake] : [lake]).map(({ reference }, i) => ({
        id: 'photo' + i, reference: image.reference, settings: { src: reference, alt: 'Photo ' + i, rounded: false }, children: [],
      })),
    });
  }
  return lake;
}

async function layouts(page, locator) {
  for (const width of [1440, 900]) {
    await page.setViewportSize({ width, height: 960 });
    await inWorkbenchThemes(page, async () => {
      await expect(locator).toBeVisible();
      expect(await locator.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
  }
}

async function verifyMediaUploadCropDedupAndDelete(page) {
  const widePng = await makePng(page, 120, 80, '#2563eb');
  const dedupPng = await makePng(page, 32, 32, '#16a34a');

  // Upload 120x80 image cropped to 1:1 -> 80x80 and verify dimensions persist.
  await page.getByTestId('media-upload').click();
  await expect(page.getByTestId('media-upload-modal')).toBeVisible();
  await page.getByTestId('media-file').setInputFiles({ name: 'cropped-hero.png', mimeType: 'image/png', buffer: widePng });
  await expect(page.getByTestId('media-crop-preset-1:1')).toBeVisible();
  await page.getByTestId('media-crop-preset-1:1').click();
  await expect(page.getByTestId('media-crop-dims')).toContainText('80 × 80');
  await page.getByTestId('media-upload-title').fill('Cropped Square');
  await page.getByTestId('media-upload-submit').click();
  await expect(page.getByTestId('media-upload-modal')).toBeHidden({ timeout: 30_000 });

  // Upload uncropped 32x32 PNG, then re-upload identical bytes to verify sha256 duplicate banner.
  await page.getByTestId('media-upload').click();
  await page.getByTestId('media-file').setInputFiles({ name: 'temp-unused.png', mimeType: 'image/png', buffer: dedupPng });
  await page.getByTestId('media-upload-title').fill('Temp Unused');
  await page.getByTestId('media-upload-submit').click();
  await expect(page.getByTestId('media-upload-modal')).toBeHidden({ timeout: 30_000 });

  await page.getByTestId('media-upload').click();
  await page.getByTestId('media-file').setInputFiles({ name: 'temp-unused-copy.png', mimeType: 'image/png', buffer: dedupPng });
  await expect(page.getByTestId('media-duplicate-banner')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('media-duplicate-banner')).toContainText('Temp Unused');
  await page.getByTestId('media-use-existing').click();
  await expect(page.getByTestId('media-upload-modal')).toBeHidden();
  await expect(page.getByTestId('media-detail-modal')).toBeVisible();

  // Delete the unused file via ConfirmDialog.
  await expect(page.getByTestId('media-delete')).toBeEnabled();
  await page.getByTestId('media-delete').click();
  const confirm = page.getByTestId('media-delete-dialog');
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: /Delete file/i }).click();
  await expect(page.getByTestId('media-detail-modal')).toBeHidden({ timeout: 20_000 });
}

async function verify(page, anonPage, origin, lake) {
  await page.goto(origin + '/workbench');
  await page.getByTestId('workbench-nav-media').click();
  await expect(page).toHaveURL(/\/workbench\/media(?:\?|$)/);
  await expect(page.getByTestId('media-item')).toHaveCount(2);

  // Unpublished private media must reject anonymous direct access.
  const privRes = await fetch(origin + lake.reference);
  expect(privRes.status).toBe(401);
  await privRes.body?.cancel();

  await test.step('@ui:workbench.media.upload crop, sha256 dedup, and unused deletion', async () => {
    await verifyMediaUploadCropDedupAndDelete(page);
  });

  await test.step('@ui:workbench.media.search @ui:workbench.media.theme-layout @ui:workbench.media.protection search, layouts, detail modal, and 409 guard', async () => {
    await page.getByTestId('media-search').fill('lake');
    const item = page.getByTestId('media-item');
    await expect(item).toHaveCount(1);
    await expect(item).toContainText('Lake-View.png');
    await expect.poll(() => item.locator('img').evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
    await layouts(page, page.getByTestId('media-library'));

    await item.click();
    const detailModal = page.getByTestId('media-detail-modal');
    await expect(detailModal).toBeVisible();
    const usages = detailModal.getByTestId('media-usage');
    await expect(usages).toHaveCount(2);
    await expect(usages.filter({ hasText: 'travel' })).toContainText('Draft');
    await expect(detailModal.getByTestId('media-delete')).toBeDisabled();
    for (const width of [1440, 900]) {
      await page.setViewportSize({ width, height: 960 });
      await expect(detailModal).toBeVisible();
      expect(await detailModal.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 960 });

    const blocked = await page.evaluate(async ({ resourceId, incarnation }) => {
      const response = await fetch('/__mosetta__/media/library', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'delete', resourceId, incarnation }),
      });
      return [response.status, (await response.json()).usages.length];
    }, lake);
    expect(blocked).toEqual([409, 2]);

    await detailModal.getByTestId('media-title').fill('Mountain Lake');
    await detailModal.getByTestId('media-save').click();
    await expect(detailModal.getByRole('heading', { name: 'Mountain Lake' })).toBeVisible();
    await expect(detailModal.getByTestId('media-save')).toBeDisabled();
    await usages.filter({ hasText: 'gallery' }).click();
  });

  await test.step('@ui:workbench.media-picker.reuse @ui:workbench.publish.media-approval @ui:workbench.canvas.kits-and-media pick cropped media on Canvas, approve private media in PublishModal, and verify 0 CLS', async () => {
    await waitForCanvasReady(page);
    await insertFromBlockPicker(page, { query: 'image', matchAttribute: 'image' });
    await waitForDraftSaved(page);
    const settings = page.getByTestId('canvas-settings').filter({ visible: true });
    if (!(await settings.count())) {
      const settingsBtn = page.getByTestId('inspector-settings-button').filter({ visible: true });
      await expect(settingsBtn).toBeVisible({ timeout: 20_000 });
      await settingsBtn.click();
    }
    await expect(settings).toBeVisible({ timeout: 20_000 });
    const pickBtn = settings.locator('[data-test-id="media-pick-src"]');
    await expect(pickBtn).toBeVisible({ timeout: 15_000 });
    await pickBtn.click();
    const picker = page.getByTestId('media-picker');
    await expect(picker).toBeVisible();
    await picker.getByTestId('media-item').filter({ hasText: 'Cropped Square' }).first().click();
    await expect(picker).toBeHidden();
    await waitForDraftSaved(page);

    const publish = page.getByTestId('canvas-publish-button').filter({ visible: true });
    await publish.click();
    const modal = page.getByTestId('publish-modal');
    await expect(modal.getByTestId('publish-modal-file')).toHaveCount(2, { timeout: 15_000 });
    await expect(modal).toContainText('Mountain Lake');
    await expect(modal).toContainText('Cropped Square');
    await expect(modal).not.toContainText('Forest');
    await modal.getByTestId('publish-modal-cancel').click();
    await publish.click();
    await expect(modal.getByTestId('publish-modal-file')).toHaveCount(2, { timeout: 15_000 });
    await modal.getByTestId('publish-modal-confirm').click();
    await expect(modal).toBeHidden({ timeout: 45_000 });

    // Anonymous verification: CDN image renders with explicit 80x80 width/height attributes for 0 CLS.
    await anonPage.goto(origin + '/gallery', { waitUntil: 'networkidle' });
    const imgs = await anonPage.locator('img').evaluateAll((els) => els.map((img) => ({
      complete: img.complete, nw: img.naturalWidth, nh: img.naturalHeight,
      w: img.getAttribute('width'), h: img.getAttribute('height'),
    })));
    expect(imgs.some((img) => img.complete && img.nw === 80 && img.nh === 80 && img.w === '80' && img.h === '80')).toBe(true);

    await page.goto(origin + '/workbench/media');
    await page.getByTestId('media-item').filter({ hasText: 'Mountain Lake' }).first().click();
    const usages = page.getByTestId('media-detail-modal').getByTestId('media-usage');
    await expect(usages.filter({ hasText: 'gallery' })).toContainText('Published');
    await expect(page.getByTestId('media-detail-modal').getByTestId('media-delete')).toBeDisabled();
    await usages.filter({ hasText: 'travel' }).click();
    await publish.click();
    await expect(modal.getByTestId('publish-modal-confirm')).toBeEnabled();
    await expect(modal.getByTestId('publish-modal-file')).toHaveCount(0);
    await expect(modal.getByTestId('publish-modal-confirm')).toHaveText('Publish');
  });
}

test('@action:editor.tools.media.place @action:editor.tools.media.finalize @action:editor.tools.media.publish @action:editor.content.publish-page Media 2.0 crop, dedup, Canvas MediaPicker reuse, private approval, and 409 protection', async ({ browser }) => {
  const env = loadCanaryEnv();
  test.skip(!['stage', 'stage-vps'].includes(env.target), 'Dedicated staging projects only');
  const site = uniqueSubdomain('e2e-media');
  const label = 'Media check ' + site;
  const ownerCtx = await browser.newContext({ storageState: env.owner.hasE2eSignIn ? undefined : (env.owner.storageState || undefined), viewport: { width: 1440, height: 960 } });
  const anonCtx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await ownerCtx.newPage();
  const anonPage = await anonCtx.newPage();
  await signInWithWorkOs(page, env, env.owner);
  const { origin } = await createSiteInCabinet(page, env, site, { retireLeftovers: false });
  try {
    await waitForVpsFixture(page, env, origin);
    const { accessToken } = await mintProjectProgramToken(page, env, { subdomain: site, label });
    await page.goto('about:blank');
    const mcp = createMcpClient(env.apiOrigin, accessToken);
    await mcp.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'media-check', version: '1' } });
    const lake = await seed(page, (name, args) => mcp.callTool(name, { site, ...args }));
    await verify(page, anonPage, origin, lake);
  } finally {
    try {
      await page.goto(env.authOrigin + '/account');
      const card = page.getByTestId('identity-account-family').filter({ hasText: label });
      if (await card.count()) {
        await card.getByTestId('identity-account-revoke').click();
        await expect(card).toContainText(/Revoked/i);
      }
    } finally {
      expect(await retireSiteInCabinet(page, env, site)).toBe(true);
      await Promise.allSettled([ownerCtx.close(), anonCtx.close()]);
    }
  }
});
