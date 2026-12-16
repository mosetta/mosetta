import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { buildDiSite } from '../../di-site/build.mjs';
import { buildDashboard } from '../../quality-dashboard/build.mjs';
import { loadCanaryEnv } from '../lib/env.mjs';
import { attachPageDiagnostics } from '../lib/diagnostics.mjs';

const pagesOrigin = 'http://mosetta-pages.test';

// Background requests can continue after startup. The runtime exposes this
// attribute after preparing the page modules.
async function openLanding(page, origin) {
  const response = await page.goto(origin + '/', { waitUntil: 'load' });
  expect(response?.status()).toBe(200);
  await expect(page.locator('#root[data-modules-holder]')).toBeAttached();
}

// Stages can serve either the dedicated editor page or the earlier embedded portal.
async function openWorkshop(page) {
  const section = page.getByTestId('story-workshop');
  const label = { name: 'Open live editor on this story', exact: true };
  const entry = section.getByRole('link', label).or(section.getByRole('button', label))
    .or(page.getByTestId('bar-edit-story')).filter({ visible: true }).first();
  await expect(entry).toBeVisible({ timeout: 20_000 });
  const standalone = await entry.getAttribute('href') === '/editor';
  await entry.click();
  if (standalone) await expect(page).toHaveURL(new URL('/editor', page.url()).href);
  const root = page.getByTestId(standalone ? 'story-editor-page' : 'story-editor-portal');
  await expect(root).toBeVisible({ timeout: 20_000 });
  const close = async () => {
    await root.getByTestId(standalone ? 'story-editor-back' : 'story-portal-close').click();
    if (standalone) {
      await expect(page).toHaveURL(new URL('/', page.url()).href);
      // The SSR chapter buttons can receive focus before their handlers are mounted.
      await expect(page.locator('#root[data-modules-holder]')).toBeAttached();
    }
    await expect(root).toBeHidden({ timeout: 10_000 });
  };
  return {
    root, close,
    status: root.getByTestId(standalone ? 'story-editor-status' : 'story-portal-status'),
    reset: root.getByTestId(standalone ? 'story-editor-reset' : 'story-portal-reset'),
  };
}

async function serveGeneratedPage(page, directory) {
  for (const [url, file] of [['/', 'index.html'], ['/app.js', 'app.js'], ['/styles.css', 'styles.css']]) {
    await page.route(pagesOrigin + url, (route) => route.fulfill({ path: join(directory, file) }));
  }
}

test.describe('Mosetta Public Front Canary', () => {
  test('Docs serves real stylesheets and keeps the Preflight sections in the article', async ({ page }) => {
    const env = loadCanaryEnv();
    test.skip(env.target !== 'stage' && env.target !== 'stage-vps', 'Docs are deployed to the two stages');
    await page.setViewportSize({ width: 900, height: 900 });
    const diag = attachPageDiagnostics(page, 'docs');
    const docs = env.siteOrigin('docs');
    const checkedStylesheets = new Set();
    for (const route of ['/', '/preflight-upgrades-and-sync']) {
      const response = await page.goto(docs + route, { waitUntil: 'networkidle' });
      expect(response?.status()).toBe(200);
      if (route === '/preflight-upgrades-and-sync') {
        await expect(page.locator('link[rel="stylesheet"][href*="/inline.css"]').first()).toBeAttached();
      }
      const hrefs = await page.locator('link[rel="stylesheet"]').evaluateAll((links) => links.map((link) => link.href));
      expect(hrefs.length, route).toBeGreaterThan(0);
      for (const href of new Set(hrefs)) {
        if (checkedStylesheets.has(href)) continue;
        const stylesheet = await page.request.get(href);
        expect(stylesheet.status(), href).toBe(200);
        expect(stylesheet.headers()['content-type'], href).toMatch(/^text\/css\b/i);
        checkedStylesheets.add(href);
      }
    }

    await expect(page.getByRole('heading', { name: /Traffic-light classification/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: /Safe batch rollback/ })).toBeVisible();
    const mediaSync = page.getByRole('heading', { name: /Bidirectional Media Sync/ });
    await expect(mediaSync).toHaveAttribute('id', '4-bidirectional-media-sync-mosetta-content-push-pull');
    const article = page.getByRole('article');
    const examples = article.locator('pre');
    await expect(examples).toHaveCount(3);
    await expect(examples.nth(1)).toContainText('mosetta upgrade rollback');
    await expect(examples.nth(1)).not.toContainText('Traffic-light classification');
    await expect(article.getByText('MCP:', { exact: true })).toBeVisible();
    const insideArticle = await article.evaluate((element) => {
      const { left, right } = element.getBoundingClientRect();
      return [...element.querySelectorAll('pre')].every((code) => {
        const bounds = code.getBoundingClientRect();
        return bounds.left >= left - 1 && bounds.right <= right + 1;
      });
    });
    expect(insideArticle).toBe(true);
    diag.assertClean('docs home and Preflight guide');
  });

  test('first-party sign-in responses omit upgrade-insecure-requests in report-only CSP', async ({ page }) => {
    const env = loadCanaryEnv();
    test.skip(env.target !== 'stage', 'WorkOS AuthKit serves the stage-cf sign-in');
    const firstPartyOrigins = new Set([env.siteOrigin('assistant'), env.authOrigin]);
    const invalidPolicies = [];
    const checked = new Set();
    page.on('response', (response) => {
      const { origin, pathname } = new URL(response.url());
      if (!firstPartyOrigins.has(origin)) return;
      checked.add(origin);
      if (/\bupgrade-insecure-requests\b/i.test(response.headers()['content-security-policy-report-only'] ?? '')) {
        invalidPolicies.push(origin + pathname);
      }
    });
    await page.goto(env.siteOrigin('assistant') + '/', { waitUntil: 'domcontentloaded' });
    await page.getByRole('link', { name: 'Open Workbench', exact: true }).first().click();
    await page.waitForURL((url) => url.hostname.endsWith('.authkit.app'));
    expect(checked).toEqual(firstPartyOrigins);
    expect(invalidPolicies).toEqual([]);
  });

  for (const colorScheme of ['dark', 'light']) {
    test(`landing keeps the Workshop instructions and chapter jumps accessible at 900px in ${colorScheme}`, async ({ page }) => {
      const env = loadCanaryEnv();
      test.skip(env.target !== 'stage' && env.target !== 'stage-vps', 'Stage landing layout regression');
      await page.setViewportSize({ width: 900, height: 900 });
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await openLanding(page, env.frontOrigin);
      const workshop = await openWorkshop(page);
      const hint = workshop.status;
      await expect(hint).toContainText(/Settings.*customize live.*Publish\./);
      await page.evaluate(() => document.fonts.ready);
      expect(await hint.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      await workshop.close();

      const timeline = page.getByTestId('story-timeline');
      const ruler = timeline.getByRole('navigation', { name: 'Story chapters' });
      const stops = ruler.getByRole('button');
      const first = stops.first();
      const last = stops.last();
      await expect(stops).toHaveCount(17);
      await first.focus();
      for (let index = 1; index < 17; index += 1) await page.keyboard.press('Tab');
      await expect(last).toBeFocused();
      await page.keyboard.press('Enter');
      const lastBeat = (await last.getAttribute('data-test-id')).replace('ruler-stop-', '');
      await expect(timeline).toHaveAttribute('data-active-beat', lastBeat);
      await expect(timeline.getByTestId(`story-beat-${lastBeat}`)).toBeInViewport();
    });
  }

  test('generated DI Benchmarks shows the throughput column at 900px', async ({ page }, testInfo) => {
    const { outDir, hasBenchmarks } = buildDiSite({ outDir: testInfo.outputPath('di') });
    expect(hasBenchmarks).toBe(true);
    await page.setViewportSize({ width: 900, height: 900 });
    await serveGeneratedPage(page, outDir);
    await page.goto(pagesOrigin + '/');
    const table = page.locator('#benchmarks').getByRole('table').first();
    await expect(table.getByRole('columnheader', { name: 'Throughput' })).toBeVisible();
    await expect(table.getByRole('cell', { name: /ops\/s/ }).first()).toBeVisible();
    const fits = await table.evaluate((element) => {
      const { left, right } = element.getBoundingClientRect();
      const container = element.parentElement.getBoundingClientRect();
      return left >= container.left - 1 && right <= container.right + 1;
    });
    expect(fits).toBe(true);
  });

  test('generated Quality Trends fits its final SHA and keeps the floor label clear of plotted points', async ({ page }, testInfo) => {
    const { qualityDir } = buildDashboard({ outDir: testInfo.outputPath('pages') });
    await page.setViewportSize({ width: 900, height: 900 });
    await serveGeneratedPage(page, qualityDir);
    await page.route(pagesOrigin + '/data/latest.json', (route) => route.fulfill({ json: {
      sha: '48fbfa9',
      generatedAt: '2026-12-12T10:00:00Z',
      coverage: { mosetta: { ratchetMinLines: 88 } },
    } }));
    await page.route(pagesOrigin + '/data/history.json', (route) => route.fulfill({ json: {
      snapshots: [{ sha: 'a8fbfa9', mosettaLinesPct: 90 }, { sha: '48fbfa9', mosettaLinesPct: 88.8 }],
    } }));
    await page.goto(pagesOrigin + '/');
    const chart = page.getByRole('img', { name: 'v8 Unit Coverage Trend (%)' });
    const floor = page.getByText('floor 88%', { exact: true });
    await expect(floor).toBeVisible();
    const sha = chart.locator('text').filter({ hasText: /^48fbfa9$/ });
    await expect(sha).toBeVisible();
    const fits = await sha.evaluate((element) => {
      const { x, width } = element.getBBox();
      return x >= 0 && x + width <= element.ownerSVGElement.viewBox.baseVal.width;
    });
    expect(fits).toBe(true);
    const floorBounds = await floor.boundingBox();
    const overlap = await chart.locator('circle').evaluateAll((dots, label) => dots.some((dot) => {
      const box = dot.getBoundingClientRect();
      return box.left < label.x + label.width && box.right > label.x && box.top < label.y + label.height && box.bottom > label.y;
    }), floorBounds);
    expect(overlap).toBe(false);
  });

  test('serves public landing page, robots.txt, sitemap.xml, and 404 cleanly without browser or server errors', async ({ browser }, testInfo) => {
    const env = loadCanaryEnv();
    const anonContext = await browser.newContext();
    const page = await anonContext.newPage();
    const diag = attachPageDiagnostics(page, 'public-front');

    try {
      await test.step('1. @ui:landing.opening.public-front Load public landing page in anonymous browser', async () => {
        await openLanding(page, env.frontOrigin);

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
            if (await img.getAttribute('loading') === 'lazy') await img.scrollIntoViewIfNeeded();
            await expect(img).toHaveJSProperty('complete', true);
            const width = await img.evaluate((el) => el.naturalWidth);
            expect(width, `Visible landing image #${i} failed to load`).toBeGreaterThan(0);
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
      await openLanding(page, env.frontOrigin);

      // Capture the original opening heading text before editing.
      const openingHeading = page.locator('h1').first();
      await expect(openingHeading).toBeVisible({ timeout: 20_000 });
      const originalHeadingText = (await openingHeading.innerText()).trim();
      expect(originalHeadingText.length).toBeGreaterThan(0);

      const workshop = await openWorkshop(page);
      const embedded = workshop.root.getByTestId('embedded-editor');
      await expect(embedded).toBeVisible({ timeout: 20_000 });

      // Wait for the real tree and canvas inside the embedded editor to load.
      const tree = embedded.getByTestId('tree');
      await expect(tree).toBeVisible({ timeout: 45_000 });
      const treeRows = tree.getByTestId('tree-node-row');
      await expect(treeRows.first()).toBeVisible({ timeout: 30_000 });

      // The workshop can start with the opening section folded.
      const opening = tree.locator('[data-reference$="/opening"]').getByTestId('tree-fold-button');
      if (await opening.getAttribute('data-folded') === 'true') await opening.click();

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
      await expect(workshop.status).toContainText(/Published rev/i, { timeout: 20_000 });

      await workshop.close();
      await expect(page.locator('h1').first()).toContainText(marker, { timeout: 20_000 });

      await testInfo.attach('public-workshop-edited.png', {
        body: await page.screenshot({ fullPage: false }),
        contentType: 'image/png',
      });

      const reopened = await openWorkshop(page);
      await expect(reopened.reset).toBeVisible({ timeout: 15_000 });
      await reopened.reset.click();
      await reopened.close();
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
      await openLanding(page, env.frontOrigin);

      // Editing is opt-in on the new landing. Older releases use an inline input.
      const toggle = page.locator('[data-inline-edit-toggle="true"]').first();
      const liveMode = await toggle.isVisible();
      if (liveMode) {
        await expect(toggle).toHaveAttribute('aria-pressed', 'false');
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-pressed', 'true');
      }
      const heading = page.locator('[data-test-id="story-editorial-heading"]').first();
      await expect(heading).toBeVisible({ timeout: 20_000 });
      const originalText = (await heading.innerText()).trim();
      await heading.click();

      const inlineInput = liveMode ? page.locator('h1[contenteditable="true"]') : page.getByTestId('landing-inline-input');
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
      await page.reload({ waitUntil: 'domcontentloaded' });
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
