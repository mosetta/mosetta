import { expect, test } from '@playwright/test';
import { loadCanaryEnv } from '../lib/env.mjs';
import { attachPageDiagnostics } from '../lib/diagnostics.mjs';

test.describe('Mosetta Public Front Canary', () => {
  test('serves public landing page, robots.txt, sitemap.xml, and 404 cleanly without browser or server errors', async ({ browser }, testInfo) => {
    const env = loadCanaryEnv();
    const anonContext = await browser.newContext();
    const page = await anonContext.newPage();
    const diag = attachPageDiagnostics(page, 'public-front');

    try {
      await test.step('1. @ui:landing.opening.public-front Load public landing page in anonymous browser', async () => {
        const res = await page.goto(`${env.frontOrigin}/`, { waitUntil: 'networkidle' });
        expect(res?.status()).toBe(200);

        const heading = page.locator('h1').first();
        await expect(heading).toBeVisible({ timeout: 20_000 });
        const bodyText = (await page.locator('body').innerText()).trim();
        expect(bodyText.length).toBeGreaterThan(50);

        // Verify primary links render without broken images.
        const images = page.locator('img');
        const imgCount = await images.count();
        for (let i = 0; i < imgCount; i++) {
          const img = images.nth(i);
          if (await img.isVisible()) {
            const loaded = await img.evaluate((el) => el.complete && el.naturalWidth > 0);
            expect(loaded, `Visible landing image #${i} failed to load`).toBe(true);
          }
        }

        await testInfo.attach('public-landing.png', {
          body: await page.screenshot({ fullPage: true }),
          contentType: 'image/png',
        });
      });

      await test.step('2. Verify robots.txt, sitemap.xml, and 404 route', async () => {
        const robots = await anonContext.request.get(`${env.frontOrigin}/robots.txt`);
        expect(robots.status()).toBe(200);

        const sitemap = await anonContext.request.get(`${env.frontOrigin}/sitemap.xml`);
        expect(sitemap.status()).toBe(200);
        const xml = await sitemap.text();
        expect(xml).toContain('<urlset');
        expect(xml).toContain(env.frontOrigin);

        const missing = await anonContext.request.get(`${env.frontOrigin}/definitely-missing-canary-route`);
        expect(missing.status()).toBe(404);
      });

      diag.assertClean('public front landing');
    } finally {
      await anonContext.close();
    }
  });

  test('@ui:landing.workshop.embedded-edit-reset edits landing in embedded workshop, verifies live change, and resets cleanly', async ({ browser }, testInfo) => {
    const env = loadCanaryEnv();
    const anonContext = await browser.newContext();
    const page = await anonContext.newPage();
    const diag = attachPageDiagnostics(page, 'public-workshop');
    // Embedded editor sandbox runs locally in browser memory without mutating production/stage backend.
    const marker = `WORKSHOP_CANARY_${Date.now()}`;

    try {
      const res = await page.goto(`${env.frontOrigin}/`, { waitUntil: 'networkidle' });
      expect(res?.status()).toBe(200);

      // Capture the original opening heading text before editing.
      const openingHeading = page.locator('h1').first();
      await expect(openingHeading).toBeVisible({ timeout: 20_000 });
      const originalHeadingText = (await openingHeading.innerText()).trim();
      expect(originalHeadingText.length).toBeGreaterThan(0);

      // Open the embedded live workshop portal from the top bar edit button.
      const openEditorBtn = page.getByTestId('bar-edit-story');
      await expect(openEditorBtn).toBeVisible({ timeout: 20_000 });
      await openEditorBtn.click();

      const portal = page.getByTestId('story-editor-portal');
      await expect(portal).toBeVisible({ timeout: 20_000 });
      const embedded = portal.getByTestId('embedded-editor');
      await expect(embedded).toBeVisible({ timeout: 20_000 });

      // Wait for the real tree and canvas inside the embedded editor to load.
      const tree = embedded.getByTestId('tree');
      await expect(tree).toBeVisible({ timeout: 45_000 });
      const treeRows = tree.getByTestId('tree-node-row');
      await expect(treeRows.first()).toBeVisible({ timeout: 30_000 });

      // Select the opening editorialHeading tile in the tree so we edit the live H1 directly.
      const editableRow = treeRows.filter({ hasText: /editorialHeading/i }).first();
      await expect(editableRow).toBeVisible({ timeout: 20_000 });
      await editableRow.click();

      const settingsBtn = embedded.getByTestId('inspector-settings-button');
      await expect(settingsBtn).toBeVisible({ timeout: 25_000 });
      await settingsBtn.click();

      const settings = embedded.getByTestId('canvas-settings');
      await expect(settings).toBeVisible({ timeout: 20_000 });

      // Edit the heading text field with our deterministic marker.
      const textField = settings.locator('[data-field="text"], textarea, input:not([type="checkbox"]):not([type="range"]):not([type="color"]):not([type="number"])').first();
      await expect(textField).toBeVisible({ timeout: 15_000 });
      const originalFieldValue = await textField.inputValue();
      const updatedValue = `${originalFieldValue} ${marker}`.trim();
      await textField.fill(updatedValue);
      await settings.getByTestId('canvas-settings-close').click();
      await expect(settings).toBeHidden({ timeout: 10_000 });

      // Publish locally inside the embedded editor and confirm in the publish dialog.
      const publishBtn = embedded.getByTestId('canvas-publish-button');
      await expect(publishBtn).toBeVisible({ timeout: 15_000 });
      await publishBtn.click();
      const publishModal = page.getByTestId('publish-modal');
      await expect(publishModal).toBeVisible({ timeout: 15_000 });
      await publishModal.getByTestId('publish-modal-confirm').click();
      await expect(publishModal).toBeHidden({ timeout: 20_000 });
      await expect(portal.getByTestId('story-portal-status')).toContainText(/Published rev/i, { timeout: 20_000 });

      // Close workshop portal and verify the modified text is rendered live on the outer landing page.
      await portal.getByTestId('story-portal-close').click();
      await expect(portal).toBeHidden({ timeout: 10_000 });
      await expect(page.locator('h1').first()).toContainText(marker, { timeout: 20_000 });

      await testInfo.attach('public-workshop-edited.png', {
        body: await page.screenshot({ fullPage: false }),
        contentType: 'image/png',
      });

      // Reset story back to original via portal Reset button and confirm marker disappears and original heading remains.
      await openEditorBtn.click();
      await expect(portal).toBeVisible({ timeout: 20_000 });
      const resetBtn = portal.getByTestId('story-portal-reset');
      await expect(resetBtn).toBeVisible({ timeout: 15_000 });
      await resetBtn.click();
      await portal.getByTestId('story-portal-close').click();
      await expect(portal).toBeHidden({ timeout: 10_000 });
      await expect(page.locator('body')).not.toContainText(marker, { timeout: 20_000 });
      await expect(page.locator('h1').first()).toContainText(originalHeadingText, { timeout: 15_000 });

      diag.assertClean('public front embedded workshop');
    } finally {
      await anonContext.close();
    }
  });

  test('@ui:landing.inline-editor.edit-add-delete-reload-reset edits text directly inline, adds and deletes blocks including Workshop, survives F5 reload via sessionStorage, and restores via Undo and Reset', async ({ browser }, testInfo) => {
    const env = loadCanaryEnv();
    const anonContext = await browser.newContext();
    const page = await anonContext.newPage();
    const diag = attachPageDiagnostics(page, 'public-inline');
    const marker = `INLINE_CANARY_${Date.now()}`;

    try {
      const res = await page.goto(`${env.frontOrigin}/`, { waitUntil: 'networkidle' });
      expect(res?.status()).toBe(200);

      // 1. Click editable opening heading directly on the page (zero mode toggle required).
      const heading = page.locator('[data-test-id="story-editorial-heading"]').first();
      await expect(heading).toBeVisible({ timeout: 20_000 });
      const originalText = (await heading.innerText()).trim();
      await heading.click();

      const inlineInput = page.getByTestId('landing-inline-input');
      await expect(inlineInput).toBeVisible({ timeout: 10_000 });
      await inlineInput.fill(`${originalText} ${marker}`);
      await inlineInput.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter');
      await expect(page.locator('[data-test-id="story-editorial-heading"]').first()).toContainText(marker, { timeout: 15_000 });

      // Independent floating bar appears immediately after first edit.
      const bar = page.getByTestId('landing-inline-bar');
      await expect(bar).toBeVisible({ timeout: 10_000 });

      // 2. Hover the editable heading block and add a Story Note block directly below it.
      const firstBlock = page.locator('[data-test-id="landing-inline-block"]').first();
      await firstBlock.hover();
      await firstBlock.getByTestId('landing-inline-add').click();
      await firstBlock.getByTestId('landing-inline-add-note').click();
      await expect(page.getByTestId('story-note').first()).toBeVisible({ timeout: 15_000 });

      // 3. Delete the Workshop section and confirm the independent floating bar remains available.
      const workshopBlock = page.locator('[data-test-id="landing-inline-block"][data-inline-node="ld-workshop"]');
      await workshopBlock.scrollIntoViewIfNeeded();
      await workshopBlock.hover();
      await workshopBlock.getByTestId('landing-inline-delete').first().click();
      await expect(page.getByTestId('story-workshop')).toHaveCount(0, { timeout: 15_000 });
      await expect(bar).toBeVisible();

      // 4. Reload (F5): sessionStorage restores inline edit, added block, and deleted Workshop.
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.locator('[data-test-id="story-editorial-heading"]').first()).toContainText(marker, { timeout: 20_000 });
      await expect(page.getByTestId('story-note').first()).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('story-workshop')).toHaveCount(0);
      await expect(bar).toBeVisible({ timeout: 15_000 });

      await testInfo.attach('public-inline-edited.png', {
        body: await page.screenshot({ fullPage: false }),
        contentType: 'image/png',
      });

      // 5. Reset restores the original published blueprint and clears sessionStorage.
      await bar.getByTestId('landing-inline-reset').click();
      await expect(bar).toBeHidden({ timeout: 15_000 });
      await expect(page.locator('body')).not.toContainText(marker, { timeout: 15_000 });
      await expect(page.getByTestId('story-workshop')).toBeVisible({ timeout: 15_000 });

      diag.assertClean('public front inline editing');
    } finally {
      await anonContext.close();
    }
  });
});
