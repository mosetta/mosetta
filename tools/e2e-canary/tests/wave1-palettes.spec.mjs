import { expect, test } from '@playwright/test';
import { signInWithWorkOs } from '../lib/auth.mjs';
import { retireSiteInCabinet, waitForVpsFixture } from '../lib/cabinet.mjs';
import { expectTextContrast, inWorkbenchThemes } from '../lib/contrast.mjs';
import { loadCanaryEnv, requireAccount, uniqueSubdomain } from '../lib/env.mjs';
import { ensurePaletteConnectedViaDeepLink, pickSelectOption, publishCurrentDraft } from '../lib/workbench.mjs';

const stageTargets = new Set(['stage', 'stage-cf', 'stage-vps']);
const blog = '@mosetta/blog-kit';
const fixture = 'mosetta-wave1-canary';
const catalogUrl = 'https://raw.githubusercontent.com/mosetta/mosetta/refs/heads/main/tools/e2e-canary/fixtures/wave1-catalog/';

async function createWaveSite(page, env, subdomain) {
  await page.goto(env.platformOrigin, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.cab-who:not(.cab-who--skeleton)')).toBeVisible();
  const form = page.getByTestId('cab-new-site');
  await expect(form, 'A free project slot is required for this canary').toBeVisible();
  await form.locator('#cab-new-subdomain').fill(subdomain);
  await form.getByRole('button', { name: /Create the site/i }).click();
  const card = page.locator(`article.cab-card[data-project="${env.siteHost(subdomain)}"]`);
  await expect(card.getByRole('link', { name: 'Open the editor' })).toBeVisible({ timeout: 150_000 });
}

async function openPalette(page, origin, palette) {
  await openWorkbenchSection(page, origin, 'distributions');
  await page.locator(`[data-test-id="distribution-card"][data-distribution="${palette}"]`).click();
  await expect(page.locator(`[data-test-id="distributions"][data-opened="${palette}"]`)).toBeVisible({ timeout: 60_000 });
}

async function openWorkbenchSection(page, origin, section) {
  await page.goto(`${origin}/workbench`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId(`workbench-nav-${section}`).click();
}

function itemRow(page, name) {
  return page.locator(`[data-test-id="pages-route"][data-page="${name}"]`);
}

async function openManagedControls(page, name) {
  const row = itemRow(page, name);
  await expect(row).toHaveAttribute('data-managed-palette', /./);
  await row.getByTestId('pages-route-versions').click();
  const modal = page.getByTestId('pages-versions-modal');
  await expect(modal).toBeVisible();
  const controls = modal.getByTestId('pages-managed-controls');
  await expect(controls).toBeVisible();
  return controls;
}

async function verifyOfferLayout(page) {
  for (const width of [1440, 900]) {
    await page.setViewportSize({ width, height: 900 });
    await inWorkbenchThemes(page, async () => {
      await page.getByTestId('native-palette-content-review').click();
      const dialog = page.getByTestId('native-palette-content-modal');
      await expect(dialog.getByRole('heading', { name: 'Managed pages and prefabs' })).toBeInViewport();
      const offers = dialog.getByTestId('palette-install-content');
      await expect(offers.locator('[data-name="blog"]').getByRole('checkbox')).toBeChecked();
      await expectTextContrast(offers.locator('[data-name="blog"]').getByText('/blog', { exact: true }));
      await expect(dialog.getByTestId('native-palette-content-install')).toBeInViewport();
      await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
      await expect(dialog).toBeHidden();
    });
  }
}

async function copyManaged(page, name, copyName, route) {
  const controls = await openManagedControls(page, name);
  await controls.getByTestId('pages-managed-copy').click();
  const dialog = page.getByTestId('pages-managed-copy-modal');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('pages-managed-copy-name').fill(copyName);
  if (route) await dialog.getByTestId('pages-managed-copy-pattern').fill(route);
  await dialog.getByTestId('pages-managed-copy-confirm').click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL((url) => url.pathname.endsWith(`/${copyName}`) && url.searchParams.has('draft'));
}

async function unlockManaged(page, name) {
  const controls = await openManagedControls(page, name);
  await controls.getByTestId('pages-managed-detach').click();
  const dialog = page.getByTestId('pages-managed-detach-modal');
  await expect(dialog).toContainText('stop receiving updates');
  await dialog.getByTestId('pages-managed-detach-confirm').click();
  await expect(dialog).toBeHidden();
  const versionsModal = page.getByTestId('pages-versions-modal');
  if (await versionsModal.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape');
    await expect(versionsModal).toBeHidden();
  }
  await expect(itemRow(page, name)).not.toHaveAttribute('data-managed-palette', /./);
  await expect(itemRow(page, name).getByTestId('pages-route-move')).toBeVisible();
}

async function reviewExternalRelease(page, version) {
  await page.getByTestId('external-tile-host-url').fill(catalogUrl);
  await page.getByTestId('external-tile-host-inspect').click();
  const palette = page.locator(`[data-test-id="external-tile-host-palette"][data-palette="${fixture}"]`);
  await pickSelectOption(page, palette.getByTestId('external-tile-host-version'), version);
  await palette.getByTestId('external-tile-host-release-review').click();
  await expect(page.getByTestId('external-tile-host-review').getByRole('heading', { name: `${fixture}@${version}` })).toBeVisible();
  await expect(page.getByTestId('external-tile-host-integrity')).toContainText('sha256-');
}

async function probe(page, origin, version) {
  const response = await page.context().request.post(`${origin}/api/server-action/${fixture}@${version}/probe/server/probe`, {
    headers: { origin }, data: {},
  });
  return { status: response.status(), body: await response.json().catch(() => null) };
}

async function expectPublicText(page, origin, path, text) {
  const response = await page.goto(`${origin}${path}`, { waitUntil: 'domcontentloaded' });
  expect(response?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: text, exact: true })).toBeVisible();
  await expect(page.getByText('Wave 1 canary tile', { exact: true })).toBeVisible();
}

async function installExternalAndRevoke(page, origin) {
  await openWorkbenchSection(page, origin, 'distributions');
  await page.getByTestId('external-tile-host-connect').click();
  await reviewExternalRelease(page, '1.0.0');
  const read = page.locator('[data-test-id="palette-capability-row"][data-capability="content.read"]');
  await expect(read.getByTestId('palette-capability-toggle')).toBeChecked();
  await page.getByTestId('external-tile-host-install').click();
  await expect(page.getByTestId('external-tile-host-installed')).toContainText('client-only');
  expect([403, 404]).toContain((await probe(page, origin, '1.0.0')).status);
  await page.getByTestId('external-tile-host-approve-server').click();
  await expect(page.getByTestId('external-tile-host-installed')).toContainText('Server actions are enabled');
  await expect.poll(() => probe(page, origin, '1.0.0')).toEqual({ status: 200, body: { release: '1.0.0' } });

  await openPalette(page, origin, fixture);
  const settings = page.getByTestId('palette-capability-settings');
  await expect(settings).toBeVisible();
  await settings.locator('[data-capability="content.read"]').getByTestId('palette-capability-toggle').uncheck();
  await expect(settings.getByTestId('palette-capability-affected')).toContainText('probe.probe');
  await settings.getByTestId('palette-capability-save').click();
  await expect(settings.getByRole('status')).toContainText('Capabilities saved');
  await expect.poll(async () => (await probe(page, origin, '1.0.0')).status).toBe(403);
}

async function upgradeExternal(page, origin) {
  await openWorkbenchSection(page, origin, 'pages');
  await copyManaged(page, 'waveOneLocked', 'waveOneCopy', '/wave-one-copy');
  await publishCurrentDraft(page, { title: 'Release one copy' });
  await openWorkbenchSection(page, origin, 'pages');
  await unlockManaged(page, 'waveOneDetach');
  await expectPublicText(page, origin, '/wave-one-locked', 'Locked page release 1');
  await expectPublicText(page, origin, '/wave-one-detach', 'Detach page release 1');
  await expectPublicText(page, origin, '/wave-one-copy', 'Locked page release 1');

  await openWorkbenchSection(page, origin, 'distributions');
  await page.getByTestId('external-tile-host-item').filter({ hasText: fixture }).getByTestId('external-tile-host-upgrade').click();
  await reviewExternalRelease(page, '2.0.0');
  const outbound = page.locator('[data-test-id="palette-capability-row"][data-capability="actions.invoke"]');
  await expect(outbound.getByTestId('palette-capability-toggle')).toBeChecked();
  await page.getByTestId('external-tile-host-install').click();
  await expect(page.getByTestId('external-tile-host-installed')).toContainText('client-only');
  expect([403, 404]).toContain((await probe(page, origin, '2.0.0')).status);
  await page.getByTestId('external-tile-host-approve-server').click();
  await expect(page.getByTestId('external-tile-host-installed')).toContainText('Server actions are enabled');
  await expect.poll(() => probe(page, origin, '2.0.0')).toEqual({ status: 200, body: { release: '2.0.0' } });
  await expectPublicText(page, origin, '/wave-one-locked', 'Locked page release 2');
  await expectPublicText(page, origin, '/wave-one-detach', 'Detach page release 1');
  await expectPublicText(page, origin, '/wave-one-copy', 'Locked page release 1');
}

test('Wave 1 palette installation, server policy, managed content and release upgrades', async ({ browser }) => {
  const target = process.env.E2E_TARGET?.trim().toLowerCase();
  test.skip(!stageTargets.has(target), 'Wave 1 canary only creates projects on stage-cf and stage-vps');
  const env = loadCanaryEnv();
  const owner = requireAccount(env.owner, 'owner');
  const subdomain = uniqueSubdomain('e2e-wave1');
  const origin = env.siteOrigin(subdomain);
  const context = await browser.newContext(owner.storageState ? { storageState: owner.storageState } : {});
  const page = await context.newPage();
  let attemptedCreate = false;
  try {
    await signInWithWorkOs(page, env, owner);
    attemptedCreate = true;
    await createWaveSite(page, env, subdomain);
    await waitForVpsFixture(page, env, origin);
    await ensurePaletteConnectedViaDeepLink(page, {
      siteOrigin: origin,
      codeOrigin: env.codeOrigin,
      ownerSubdomain: 'blog-kit',
      palette: blog,
      installPages: false,
    });
    await openPalette(page, origin, blog);

    await test.step('@ui:workbench.distributions.native-managed-content Review and install the Blog kit at both sizes and themes', async () => {
      await verifyOfferLayout(page);
      await page.getByTestId('native-palette-content-review').click();
      const dialog = page.getByTestId('native-palette-content-modal');
      for (const name of ['blog', 'blogArticle', 'blogIntro']) {
        await expect(dialog.locator(`[data-name="${name}"]`).getByRole('checkbox')).toBeChecked();
      }
      await dialog.getByTestId('native-palette-content-install').click();
      await expect(dialog).toBeHidden();
      const publicBlog = await context.request.get(`${origin}/blog`);
      expect(publicBlog.status()).toBe(200);
    });

    await test.step('@ui:workbench.pages.managed-unlock-and-copy Copy a page and a prefab, then unlock the article', async () => {
      await openWorkbenchSection(page, origin, 'pages');
      await copyManaged(page, 'blog', 'blogCopy', '/blog-copy');
      await openWorkbenchSection(page, origin, 'pages');
      await expect(itemRow(page, 'blog')).toHaveAttribute('data-managed-palette', blog);
      await expect(itemRow(page, 'blogCopy')).toBeVisible();
      await expect(itemRow(page, 'blogCopy')).not.toHaveAttribute('data-managed-palette', /./);
      await unlockManaged(page, 'blogArticle');
      await openWorkbenchSection(page, origin, 'prefabs');
      await copyManaged(page, 'blogIntro', 'blogIntroCopy');
      await openWorkbenchSection(page, origin, 'prefabs');
      await expect(itemRow(page, 'blogIntro')).toHaveAttribute('data-managed-palette', blog);
      await expect(itemRow(page, 'blogIntroCopy')).toBeVisible();
      await expect(itemRow(page, 'blogIntroCopy')).not.toHaveAttribute('data-managed-palette', /./);
    });
    await test.step('@ui:workbench.distributions.external-catalog-install @ui:workbench.distributions.capability-settings Install a pinned release, approve it and revoke its required capability', () => installExternalAndRevoke(page, origin));
    await test.step('@ui:workbench.distributions.upgrade-capability-consent Review the new release and update only the locked content', () => upgradeExternal(page, origin));
  } finally {
    const retired = attemptedCreate ? await retireSiteInCabinet(page, env, subdomain) : true;
    await context.close();
    expect.soft(retired, `Retired ${subdomain}`).toBe(true);
  }
});
