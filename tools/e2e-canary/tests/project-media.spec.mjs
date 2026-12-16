import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { mintProjectProgramToken, signInWithWorkOs } from '../lib/auth.mjs';
import { createSiteInCabinet, retireSiteInCabinet, waitForVpsFixture } from '../lib/cabinet.mjs';
import { inWorkbenchThemes } from '../lib/contrast.mjs';
import { loadCanaryEnv, SYNTHETIC_PNG, uniqueSubdomain } from '../lib/env.mjs';
import { createMcpClient } from '../lib/mcp.mjs';

async function upload(call, name, bytes) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const { upload, ticket } = await call('media_upload_url', {
    name, scopeId: 'common', type: 'image/png', size: bytes.length, sha256,
  });
  const put = await fetch(upload.url, { method: upload.method || 'PUT', headers: upload.headers, body: bytes });
  await put.body?.cancel();
  expect(put.ok).toBe(true);
  return call('complete_media', { ticket });
}

async function seed(page, call) {
  const { blocks } = await call('list_blocks');
  const image = blocks.find((block) => /\/image(?:\/component)?$/.test(block.reference));
  const hero = await upload(call, 'Forest.png', SYNTHETIC_PNG);
  await call('publish_media', { resourceId: hero.resourceId, incarnation: hero.incarnation });
  const bytes = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 8;
    const context = canvas.getContext('2d');
    context.fillRect(0, 0, 8, 8);
    return canvas.toDataURL().split(',')[1];
  });
  const lake = await upload(call, 'Lake-View.png', Buffer.from(bytes, 'base64'));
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

async function verify(page, origin, lake) {
  await page.goto(origin + '/workbench');
  await page.getByTestId('workbench-nav-media').click();
  await expect(page).toHaveURL(/\/workbench\/media(?:\?|$)/);
  await expect(page.getByTestId('media-item')).toHaveCount(2);
  await page.getByTestId('media-search').fill('lake');
  const item = page.getByTestId('media-item');
  await expect(item).toHaveCount(1);
  await expect(item).toContainText('Lake-View.png');
  await expect.poll(() => item.locator('img').evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
  await layouts(page, page.getByTestId('media-library'));
  await item.click();
  const usages = page.getByTestId('media-usage');
  await expect(usages).toHaveCount(2);
  await expect(usages.filter({ hasText: 'travel' })).toContainText('Draft');
  await expect(page.getByTestId('media-delete')).toBeDisabled();
  await layouts(page, page.getByTestId('media-details'));
  const blocked = await page.evaluate(async ({ resourceId, incarnation }) => {
    const response = await fetch('/__mosetta__/media/library', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'delete', resourceId, incarnation }),
    });
    return [response.status, (await response.json()).usages.length];
  }, lake);
  expect(blocked).toEqual([409, 2]);
  await page.getByTestId('media-title').fill('Mountain Lake');
  await page.getByTestId('media-save').click();
  await expect(page.getByText('Saved. All links still point to this file.')).toBeVisible();
  await usages.filter({ hasText: 'gallery' }).click();
  const publish = page.getByTestId('canvas-publish-button').filter({ visible: true });
  await publish.click();
  const modal = page.getByTestId('publish-modal');
  await expect(modal.getByTestId('publish-modal-file')).toHaveCount(1);
  await expect(modal.getByTestId('publish-modal-file')).toContainText('Mountain Lake');
  await expect(modal).not.toContainText('Forest');
  await modal.getByTestId('publish-modal-cancel').click();
  await publish.click();
  await expect(modal.getByTestId('publish-modal-file')).toHaveCount(1);
  await modal.getByTestId('publish-modal-confirm').click();
  await expect(modal).toBeHidden({ timeout: 45000 });
  await page.goto(origin + '/workbench/media/' + lake.resourceId);
  await expect(usages.filter({ hasText: 'gallery' })).toContainText('Published');
  await expect(page.getByTestId('media-delete')).toBeDisabled();
  await usages.filter({ hasText: 'travel' }).click();
  await publish.click();
  await expect(modal.getByTestId('publish-modal-confirm')).toBeEnabled();
  await expect(modal.getByTestId('publish-modal-file')).toHaveCount(0);
  await expect(modal.getByTestId('publish-modal-confirm')).toHaveText('Publish');
}

// Covers the external editor palette case workbench.media.theme-layout.
test('reuse a private photo, review only new releases and protect active references', async ({ page }) => {
  const env = loadCanaryEnv();
  test.skip(!['stage', 'stage-vps'].includes(env.target), 'Dedicated staging projects only');
  const site = uniqueSubdomain('media');
  const label = 'Media check ' + site;
  await signInWithWorkOs(page, env, env.owner);
  const { origin } = await createSiteInCabinet(page, env, site, { retireLeftovers: false });
  try {
    await waitForVpsFixture(page, env, origin);
    const { accessToken } = await mintProjectProgramToken(page, env, { subdomain: site, label });
    await page.goto('about:blank');
    const mcp = createMcpClient(env.apiOrigin, accessToken);
    await mcp.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'media-check', version: '1' } });
    const lake = await seed(page, (name, args) => mcp.callTool(name, { site, ...args }));
    await verify(page, origin, lake);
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
    }
  }
});
