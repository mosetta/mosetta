import crypto from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loadCanaryEnv, requireAccount, uniqueSubdomain } from '../lib/env.mjs';
import { attachPageDiagnostics } from '../lib/diagnostics.mjs';
import { expectSettingsContrast, expectTextContrast, inWorkbenchThemes } from '../lib/contrast.mjs';
import { acceptInvitationInBrowser, mintProjectProgramToken, signInWithWorkOs } from '../lib/auth.mjs';
import { createSiteInCabinet, retireLeftoverCanarySites, retireSiteInCabinet, verifyCabinetSiteSettings, waitForVpsFixture } from '../lib/cabinet.mjs';
import { verifyCabinetNewSiteLayout } from '../lib/cabinetLayout.mjs';
import { verifyMcpSession } from '../lib/paletteDeploy.mjs';
import { ensurePaletteConnectedViaDeepLink, insertFromBlockPicker, openSelectedBlockSettings, pickSelectOption, publishCurrentDraft, selectWorkbenchScope, waitForCanvasReady, waitForDraftSaved } from '../lib/workbench.mjs';

async function publishWhileListedInAnotherSession({ browser, ownerPage, ownerCreds, env, siteOrigin }) {
  const otherContext = await browser.newContext(ownerCreds.storageState ? { storageState: ownerCreds.storageState } : {});
  const other = await otherContext.newPage();
  const draftId = new URL(ownerPage.url()).searchParams.get('draft');
  expect(draftId).toBeTruthy();
  try {
    await signInWithWorkOs(other, env, ownerCreds);
    await other.goto(`${siteOrigin}/workbench/pages/uiLab?rev=1`, { waitUntil: 'domcontentloaded' });
    const picker = other.getByTestId('workbench-picker');
    const pickerButton = other.getByTestId('workbench-tab-new');
    const route = picker.locator('[data-test-id="pages-route"][data-page="uiLab"]');
    await pickerButton.click();
    await route.getByRole('button', { name: 'Show versions', exact: true }).click();
    const staleDraft = route.locator(`[data-test-id="pages-draft-row"][data-draft-id="${draftId}"]`);
    await expect(staleDraft).toBeVisible({ timeout: 30_000 });

    await publishCurrentDraft(ownerPage, { title: 'UI Lab v2 cloned from r1' });

    const failedPreviews = [];
    other.on('response', (res) => {
      if (res.status() >= 400 && new URL(res.url()).pathname === '/ui-lab') failedPreviews.push(res.status());
    });
    let releaseDraftRead;
    const heldRead = new Promise((resolve) => { releaseDraftRead = resolve; });
    await other.route('**/loadPageDraft', async (intercepted) => {
      await heldRead;
      await intercepted.continue();
    }, { times: 1 });
    const draftResponse = other.waitForResponse((res) => res.url().endsWith('/loadPageDraft'), { timeout: 30_000 });
    try {
      await staleDraft.locator('button[data-action="open"]').click();
      await expect(other.getByTestId('workbench-canvas-loading')).toHaveText('Loading page…');
      await expect(other.getByText('Open a page draft (Pages panel)')).toBeHidden();
      await expect(other.getByText('The preview of the opened page will appear here')).toBeHidden();
      const loadingTab = other.getByRole('tab', { selected: true });
      await expect(loadingTab).toHaveText('uiLab · Draft');
      await expect(loadingTab).not.toContainText(draftId.slice(0, 8));
    } finally {
      releaseDraftRead();
    }
    const response = await draftResponse;
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ ok: false, code: 'NO_DRAFT' });
    const front = other.locator('[data-test-id="workbench-canvas"][data-front]');
    await expect(front.getByTestId('canvas-readonly-badge')).toHaveText('published r2 — read-only', { timeout: 30_000 });
    await expect(front.getByTestId('inspector')).toHaveAttribute('data-overlay-connected', 'true', { timeout: 45_000 });
    await expect(other.getByText(/The page uiLab is gone/)).toHaveCount(0);
    expect(failedPreviews).toEqual([]);

    await pickerButton.click();
    await route.getByRole('button', { name: 'Show versions', exact: true }).click();
    await expect(staleDraft).toHaveCount(0);
    const archived = route.locator('[data-test-id="pages-publish-row"][data-rev="1"]');
    await expect(archived).toHaveAttribute('data-status', 'archived');
    await expect(other.getByRole('tooltip').filter({ hasText: 'Hide the versions' })).toHaveCount(0);
    await archived.locator('button[data-action="open"]').click();
    await expect(front.getByTestId('canvas-readonly-badge')).toHaveText('archived r1 — read-only', { timeout: 30_000 });
  } finally {
    await otherContext.close();
  }
}

async function expectAuthTheme(page, origin, path, theme, navigate) {
  const document = page.waitForResponse((response) =>
    new URL(response.url()).origin === origin
    && new URL(response.url()).pathname === path
    && response.request().isNavigationRequest()
    && response.status() === 200,
  );
  await navigate();
  expect(await (await document).text()).toContain(`<html lang="en" data-theme="${theme}">`);
  await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
}

async function verifyCabinetAuthThemes(page, env, runTag) {
  const initialViewport = page.viewportSize();
  try {
    for (const [width, theme] of [[900, 'dark'], [1440, 'light'], [1440, 'dark'], [900, 'light']]) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: theme === 'dark' ? 'light' : 'dark' });
      await page.goto(env.platformOrigin, { waitUntil: 'domcontentloaded' });
      const toggle = page.getByTestId('platform-theme-toggle');
      await expect(toggle).toBeVisible();
      if (await toggle.getAttribute('data-theme-value') === theme) await toggle.click();
      await toggle.click();
      await expect(toggle).toHaveAttribute('data-theme-value', theme);
      await expectAuthTheme(page, env.authOrigin, '/account', theme, () => page.getByTestId('cab-account-link').click());
      await expect(page.getByRole('link', { name: 'API keys' })).toBeInViewport();
      await expect(page.getByRole('link', { name: 'Sessions', exact: true })).toBeInViewport();
      await page.locator('input[name="label"]').fill(`Canary Theme ${runTag} ${width} ${theme}`);
      await expectAuthTheme(page, env.authOrigin, '/authorize', theme, () => page.getByTestId('identity-account-new-program').click());
      await page.getByTestId('identity-consent-deny-button').click();
      await expect(page.getByRole('heading', { name: /Program connection cancelled/i })).toBeVisible();
    }

    await page.context().clearCookies({ name: 'mosetta_theme' });
    for (const colorScheme of ['dark', 'light']) {
      await page.emulateMedia({ colorScheme });
      const account = await page.goto(`${env.authOrigin}/account`);
      expect(await account.text()).toContain('<html lang="en">');
      await expect(page.locator('html')).toHaveCSS('color-scheme', colorScheme);
    }
    await page.getByRole('link', { name: 'Sessions', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Browser sessions' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'API keys' })).toBeInViewport();
    await expectAuthTheme(page, env.authOrigin, '/account', 'dark', () => page.getByRole('button', { name: 'Dark theme', exact: true }).click());
    await page.getByRole('link', { name: 'Projects', exact: true }).click();
    await expect(page.getByTestId('platform-theme-toggle')).toHaveAttribute('data-theme-value', 'dark');
  } finally {
    if (initialViewport) await page.setViewportSize(initialViewport);
    await page.emulateMedia({ colorScheme: null });
  }
}

async function expectCabinetFieldStyles(field) {
  await expect(field).toBeVisible();
  await field.blur();
  const styles = () => field.evaluate((input) => {
    const { borderTopColor, borderTopLeftRadius, boxShadow, height, paddingInlineStart } = getComputedStyle(input);
    return { borderTopColor, borderTopLeftRadius, boxShadow, height, paddingInlineStart };
  });
  await expect.poll(async () => Number.parseFloat((await styles()).borderTopLeftRadius)).toBeGreaterThan(0);
  await field.evaluate((input) => Promise.allSettled(input.getAnimations().map((animation) => animation.finished)));
  const baseline = await styles();
  expect(Number.parseFloat(baseline.height)).toBeGreaterThanOrEqual(34);
  expect(Number.parseFloat(baseline.paddingInlineStart)).toBeGreaterThan(0);
  await field.focus();
  await expect(field).toHaveCSS('outline-style', 'none');
  await expect.poll(async () => (await styles()).boxShadow).not.toBe(baseline.boxShadow);
  return { idle: baseline, focusRing: (await styles()).boxShadow };
}

async function verifyCabinetSiteLayout(page, env, subdomain) {
  const initialViewport = page.viewportSize();
  try {
    await page.setViewportSize({ width: 900, height: 900 });
    const name = page.getByRole('heading', { name: subdomain, exact: true });
    await expect(name).toBeVisible();
    const shell = page.getByTestId('platform-shell');
    const toggle = page.getByTestId('platform-theme-toggle');
    const initialTheme = await shell.getAttribute('data-theme');
    for (const theme of ['dark', 'light']) {
      if (await shell.getAttribute('data-theme') !== theme) await toggle.click();
      await expect(shell).toHaveAttribute('data-theme', theme);
      expect(await name.evaluate((heading) => heading.scrollWidth - heading.clientWidth)).toBeLessThanOrEqual(1);
    }
    if (await shell.getAttribute('data-theme') !== initialTheme) await toggle.click();
    await page.getByTestId('site-remove').click();
    await expectCabinetFieldStyles(page.getByTestId('site-remove-name'));
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.goto(`${env.platformOrigin}/sites/${subdomain}/secrets`);
    await expect(page.getByTestId('site-secrets-moved')).toBeVisible();
    await expect(page.locator('[data-test-id="site-settings-tab"][aria-current="page"]')).toHaveCount(0);
    await page.getByRole('link', { name: 'Your domain', exact: true }).click();
    await expect(page.getByTestId('site-domains-workbench-link')).toHaveAttribute('href', `${env.siteOrigin(subdomain)}/workbench/domains`);
  } finally {
    if (initialViewport) await page.setViewportSize(initialViewport);
  }
}

test.describe('Mosetta Workbench, Kits, Cabinet & Auth Extended UI Canary', () => {
  test('exercises Cabinet/Auth edge flows, Canvas/Tree/SEO/SSR/Share/Versions, Kits, Prefabs, Palettes, API, Scopes/Roles/People, and Assistant drawer', async ({ browser }, testInfo) => {
    const env = loadCanaryEnv();
    const ownerCreds = requireAccount(env.owner, 'owner');
    const editorCreds = requireAccount(env.editor, 'editor');

    const subdomain = uniqueSubdomain('e2e-ui');
    const runTag = crypto.randomBytes(4).toString('hex');
    const siteOrigin = env.siteOrigin(subdomain);

    const ownerContext = await browser.newContext(
      ownerCreds.storageState ? { storageState: ownerCreds.storageState } : {},
    );
    // Grant clipboard permissions so canvas-share-preview clipboard copy succeeds cleanly.
    await ownerContext.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: siteOrigin }).catch(() => undefined);
    const ownerPage = await ownerContext.newPage();
    const ownerDiag = attachPageDiagnostics(ownerPage, 'ui-owner');
    ownerDiag.ignorePattern('previewToken=');

    let editorContext = null;
    let siteCreated = false;

    try {
      await test.step('1. @ui:platform.start.interview-and-launch @ui:platform.github.error-feedback @ui:platform.shell.auth-consent-and-keys Owner signs in and verifies /start Russian flow, /github error UI, and /authorize Deny branch', async () => {
        await signInWithWorkOs(ownerPage, env, ownerCreds);
        await retireLeftoverCanarySites(ownerPage, env);

        // Cabinet /start Russian language flow (pre-creation while 0/1 quota is free).
        await ownerPage.goto(`${env.platformOrigin}/start`, { waitUntil: 'domcontentloaded' });
        const interview = ownerPage.getByTestId('interview');
        await expect(interview).toBeVisible({ timeout: 30_000 });
        await interview.getByTestId('interview-option').filter({ hasText: /Русский/i }).first().click();
        await expect(interview).toHaveAttribute('lang', 'ru', { timeout: 15_000 });
        await expect(ownerPage.getByRole('heading', { name: /Соберём ваш сайт/i })).toBeVisible({ timeout: 15_000 });
        await expect(ownerPage.locator('[data-test-id="interview-question"][data-question="role"]')).toBeVisible({ timeout: 15_000 });
        await ownerPage.getByTestId('interview-back').click();
        await expect(ownerPage.locator('[data-test-id="interview-question"][data-question="language"]')).toBeVisible({ timeout: 15_000 });

        if (env.target !== 'prod') {
          await interview.getByTestId('interview-option').filter({ hasText: /^English$/ }).click();
          const role = ownerPage.locator('[data-test-id="interview-question"][data-question="role"]');
          await expect(role.locator('.iv-question__hint').first()).toHaveCSS('text-wrap-style', 'pretty');
        }

        // Cabinet /github unknown-step UI error state.
        await ownerPage.goto(`${env.platformOrigin}/github/unknown-step`, { waitUntil: 'domcontentloaded' });
        const ghSection = ownerPage.locator('[data-test-id="cab-github"][data-state="failed"]');
        await expect(ghSection).toBeVisible({ timeout: 20_000 });
        await expect(ghSection).toContainText(/There is no such step of connecting GitHub/i);

        if (env.target !== 'prod') {
          await ownerPage.goto(`${env.platformOrigin}/github/callback`, { waitUntil: 'domcontentloaded' });
          const notice = ownerPage.getByTestId('cab-github-error');
          await expect(notice.getByRole('paragraph')).toHaveText(
            /^(This GitHub connection did not start here\. Go back and connect again\.|GitHub connections require an app configured for this platform\.)$/,
          );
          await expect(notice.getByRole('link', { name: 'Back to moving your site' })).toHaveAttribute('href', '/start');
          await verifyCabinetAuthThemes(ownerPage, env, runTag);
          return;
        }

        // Auth /authorize OAuth consent Deny flow.
        await ownerPage.goto(`${env.authOrigin}/account`, { waitUntil: 'domcontentloaded' });
        await ownerPage.locator('input[name="label"]').fill(`Canary Deny ${runTag}`);
        await ownerPage.getByTestId('identity-account-new-program').click();
        const denyBtn = ownerPage.getByTestId('identity-consent-deny-button');
        await expect(denyBtn).toBeVisible({ timeout: 30_000 });
        await denyBtn.click();
        await expect(ownerPage.getByRole('heading', { name: /Program connection cancelled/i })).toBeVisible({ timeout: 30_000 });
      });

      if (env.target !== 'prod') {
        await test.step('@ui:platform.projects.new-site-layout Owner checks the empty site card and address field', async () => {
          await verifyCabinetNewSiteLayout(ownerPage, env);
        });
      }

      await test.step('2. @ui:platform.projects.create-limit-and-retire @ui:platform.shell.auth-consent-and-keys Owner creates site, verifies 1/1 limit-reached UI (Home & /start), and tests /account program key revoke', async () => {
        await createSiteInCabinet(ownerPage, env, subdomain);
        siteCreated = true;

        // Cabinet Home limit-reached UI (testowner has project_limit = 1). The "{owned} of {limit} created"
        // quota is rendered in the page header (a console Badge since @mosetta/platform@0.0.79).
        await ownerPage.goto(`${env.platformOrigin}/`, { waitUntil: 'domcontentloaded' });
        await expect(ownerPage.locator('header.cab-page-header')).toContainText(/1 of 1 created/i, { timeout: 30_000 });
        await expect(ownerPage.getByTestId('cab-new-site')).toHaveCount(0);
        await expect(ownerPage.getByTestId('cab-move-site')).toHaveCount(0);
        await expect(ownerPage.locator('p.cab-quiet')).toContainText(/You have created all 1 of your sites/i);

        if (env.target !== 'prod') await verifyCabinetSiteLayout(ownerPage, env, subdomain);

        // /start limit-reached UI.
        await ownerPage.goto(`${env.platformOrigin}/start`, { waitUntil: 'domcontentloaded' });
        await expect(ownerPage.locator('p.cab-quiet')).toContainText(/You have created all 1 of your sites/i, { timeout: 20_000 });
        await expect(ownerPage.getByTestId('interview')).toHaveCount(0);

        // Mint a program key, confirm it works on MCP, then revoke it in /account UI and confirm 401.
        const revokeLabel = `Canary Revoke ${runTag}`;
        const minted = await mintProjectProgramToken(ownerPage, env, { subdomain, label: revokeLabel });
        const mcpOk = await verifyMcpSession(env.apiOrigin, minted.accessToken, subdomain);
        expect(mcpOk.toolCount).toBeGreaterThanOrEqual(10);

        await ownerPage.goto(`${env.authOrigin}/account`, { waitUntil: 'domcontentloaded' });
        const keyCard = ownerPage
          .locator('article[data-test-id="identity-account-family"][data-kind="program"]')
          .filter({ hasText: revokeLabel })
          .first();
        await expect(keyCard).toBeVisible({ timeout: 30_000 });
        if (env.target !== 'prod') {
          await expect(keyCard.getByTestId('identity-account-revoke')).toBeInViewport();
          await expect(ownerPage.locator('[data-kind="session"][data-test-id="identity-account-family"]')).toHaveCount(0);
        }
        await keyCard.getByTestId('identity-account-revoke').click();
        await ownerPage.waitForLoadState('domcontentloaded');

        const revokedCard = ownerPage
          .locator('article[data-test-id="identity-account-family"][data-kind="program"]')
          .filter({ hasText: revokeLabel })
          .first();
        await expect(revokedCard).toContainText(/Revoked/i, { timeout: 20_000 });
        await expect(revokedCard.getByTestId('identity-account-revoke')).toHaveCount(0);

        // Verify the revoked Bearer token is rejected by api.mosetta.{org,dev}/mcp within AUTHORIZATION_TTL_MS (10s).
        await expect.poll(async () => {
          const revokedRes = await ownerContext.request.post(`${env.apiOrigin}/mcp`, {
            headers: {
              authorization: `Bearer ${minted.accessToken}`,
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
            },
            data: {
              jsonrpc: '2.0',
              id: 1,
              method: 'initialize',
              params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'canary-revoke-check', version: '0.1.0' } },
            },
          });
          return revokedRes.status();
        }, { timeout: 15_000, intervals: [1_000, 2_000, 3_000] }).toBe(401);
      });

      await test.step('3. @ui:platform.shell.theme-toggle @ui:workbench.shell.theme-toggle @ui:workbench.shell.sidebar-pin @ui:workbench.pages.create-and-delete @ui:workbench.canvas.settings-and-autosave Cabinet/Workbench NovaContour theme persistence, Workbench shell (sidebar pin/fold/unfold, profile menu) and Pages panel (refresh, create /ui-lab, SEO & SSR settings)', async () => {
        // Verify Cabinet opens in dark theme by default, toggles to light, persists across reload and into Workbench.
        await ownerPage.goto(`${env.platformOrigin}/`, { waitUntil: 'networkidle' });
        const cabShell = ownerPage.getByTestId('platform-shell');
        await expect(cabShell).toBeVisible({ timeout: 30_000 });
        await expect(cabShell).toHaveAttribute('data-theme', 'dark');
        const cabThemeBtn = ownerPage.getByTestId('platform-theme-toggle');
        await expect(cabThemeBtn).toBeVisible({ timeout: 10_000 });
        await cabThemeBtn.click();
        await expect(cabShell).toHaveAttribute('data-theme', 'light');
        await ownerPage.reload({ waitUntil: 'networkidle' });
        await expect(ownerPage.getByTestId('platform-shell')).toHaveAttribute('data-theme', 'light');

        await waitForVpsFixture(ownerPage, env, siteOrigin);
        await ownerPage.goto(`${siteOrigin}/workbench`, { waitUntil: env.target === 'stage-vps' ? 'domcontentloaded' : 'networkidle' });
        await expect(ownerPage.getByTestId('workbench-home')).toBeVisible({ timeout: 45_000 });
        const wbShell = ownerPage.getByTestId('workbench');
        await expect(wbShell).toHaveAttribute('data-theme', 'light');
        const wbThemeBtn = ownerPage.getByTestId('workbench-theme-toggle');
        await expect(wbThemeBtn).toBeVisible({ timeout: 15_000 });
        await wbThemeBtn.click();
        await expect(wbShell).toHaveAttribute('data-theme', 'dark');

        // Sidebar pin / unpin / fold / unfold.
        const pinBtn = ownerPage.getByTestId('workbench-sidebar-pin');
        await expect(pinBtn).toBeVisible({ timeout: 15_000 });
        await pinBtn.click();
        await expect(pinBtn).toHaveAttribute('aria-pressed', 'true');
        await pinBtn.click();
        await expect(pinBtn).toHaveAttribute('aria-pressed', 'false');

        await ownerPage.getByTestId('workbench-sidebar-fold').click();
        await expect(ownerPage.getByTestId('workbench-sidebar-unfold')).toBeVisible({ timeout: 10_000 });
        await ownerPage.getByTestId('workbench-sidebar-unfold').click();
        await expect(ownerPage.getByTestId('workbench-nav-pages')).toBeVisible({ timeout: 10_000 });

        // Profile menu (do NOT click Sign out so the 365-day canary session stays active).
        const accountMenu = ownerPage.getByTestId('workbench-account');
        await accountMenu.locator('summary.workbench__account-trigger').click();
        await expect(accountMenu.getByRole('link', { name: /Sessions and keys/i })).toBeVisible({ timeout: 10_000 });
        await expect(accountMenu.getByRole('button', { name: /Sign out/i })).toBeVisible({ timeout: 10_000 });
        await accountMenu.locator('summary.workbench__account-trigger').click();

        // Pages panel: refresh live site + create /ui-lab.
        await ownerPage.getByTestId('workbench-nav-pages').click();
        await expect(ownerPage.getByTestId('pages-panel')).toBeVisible({ timeout: 30_000 });
        await ownerPage.getByTestId('pages-panel-refresh-site').click();
        await expect(ownerPage.getByTestId('pages-panel-refreshed')).toBeVisible({ timeout: 20_000 });

        await ownerPage.getByTestId('pages-panel-create').click();
        const modal = ownerPage.getByTestId('pages-create-modal');
        await expect(modal).toBeVisible({ timeout: 15_000 });
        await modal.getByTestId('pages-create-input').fill('/ui-lab');
        await modal.getByTestId('pages-create-submit').click();
        await expect(modal).toBeHidden({ timeout: 30_000 });

        // Page settings: SEO meta fields + Other tab SSR toggle.
        await waitForCanvasReady(ownerPage);
        await ownerPage.getByTestId('canvas-page-settings').click();
        const settings = ownerPage.getByTestId('canvas-settings');
        await expect(settings).toBeVisible({ timeout: 20_000 });
        await settings.getByTestId('settings-meta-title').fill(`UI Lab Title ${runTag}`);
        await settings.getByTestId('settings-meta-description').fill(`UI Lab SEO description ${runTag}`);
        const noindex = settings.getByTestId('settings-meta-noindex');
        await noindex.check();
        await noindex.uncheck();

        await settings.locator('[data-test-id="canvas-settings-tab"][data-tab="other"]').click();
        const ssrToggle = settings.getByTestId('settings-ssr-toggle');
        await expect(ssrToggle).toBeVisible({ timeout: 15_000 });
        await ssrToggle.check();
        await settings.getByTestId('canvas-settings-close').click();
        await expect(settings).toBeHidden({ timeout: 10_000 });
      });

      await test.step('4. @ui:workbench.canvas.clipboard-and-delete @ui:workbench.canvas.undo-redo @ui:workbench.canvas.inspector-selection @ui:workbench.canvas.action-bar-and-preview-links @ui:workbench.tree.slots-and-reorder @ui:workbench.pages.search-and-discard @action:editor.content.discard-page-draft @action:editor.content.delete-page Canvas editing (text inline toolbar, copy/paste, undo/redo, overlay delete, tree reorder, fullscreen, inspector toggle, share preview, versions & discard)', async () => {
        // Insert Heading and edit text + verify inline markup toolbar.
        const stage = env.target !== 'prod';
        const wideViewport = ownerPage.viewportSize();
        if (stage) await ownerPage.setViewportSize({ width: 900, height: 900 });
        await insertFromBlockPicker(ownerPage, { query: 'heading', kind: 'component', checkPlacement: stage });
        if (stage && wideViewport) await ownerPage.setViewportSize(wideViewport);
        await waitForCanvasReady(ownerPage);
        const settings = await openSelectedBlockSettings(ownerPage);
        await settings.locator('[data-test-id="canvas-settings-tab"][data-tab="main"]').click();
        const headingInput = settings.locator('textarea[data-field="text"]');
        await expect(headingInput).toBeVisible({ timeout: 15_000 });
        await headingInput.fill(`Lab Heading v1 ${runTag}`);
        await expect(settings.locator('[data-inline-toolbar] [data-inline-mark="bold"]')).toBeVisible();
        await settings.getByTestId('canvas-settings-close').click();

        // Insert Text block and edit content.
        await insertFromBlockPicker(ownerPage, { query: 'text', kind: 'component' });
        await waitForCanvasReady(ownerPage);
        await openSelectedBlockSettings(ownerPage);
        await settings.locator('textarea[data-field="text"]').fill(`Lab Body ${runTag}`);
        if (stage) {
          const otherTab = settings.locator('[data-test-id="canvas-settings-tab"][data-tab="other"]');
          await otherTab.click();
          await otherTab.hover();
          await expect(settings.getByTestId('settings-ssr-toggle')).toBeVisible();
          await expect(ownerPage.getByRole('tooltip').filter({ hasText: /server rendering/ })).toHaveCount(0);
          await settings.locator('[data-test-id="canvas-settings-tab"][data-tab="main"]').click();
        }
        await inWorkbenchThemes(ownerPage, (theme) => expectSettingsContrast(
          settings.getByTestId('settings-hosted-form'), ['tone', 'size'], theme,
        ));
        await settings.getByTestId('canvas-settings-close').click();

        // Ensure Tree panel is visible so we can verify node counts and reorder.
        const tree = ownerPage.getByTestId('tree');
        if (!(await tree.isVisible().catch(() => false))) {
          await ownerPage.getByTestId('canvas-tree-toggle').click();
        }
        await expect(tree).toBeVisible({ timeout: 15_000 });
        const countBefore = await tree.getByTestId('tree-node-row').count();

        // Copy + Paste + Undo + Redo + Overlay Delete.
        await ownerPage.getByTestId('canvas-copy-button').click();
        await ownerPage.getByTestId('canvas-paste-button').click();
        await expect(tree.getByTestId('tree-node-row')).toHaveCount(countBefore + 1, { timeout: 15_000 });

        await ownerPage.getByTestId('canvas-undo-button').click();
        await expect(tree.getByTestId('tree-node-row')).toHaveCount(countBefore, { timeout: 15_000 });

        await ownerPage.getByTestId('canvas-redo-button').click();
        await expect(tree.getByTestId('tree-node-row')).toHaveCount(countBefore + 1, { timeout: 15_000 });

        // Re-select the pasted block in the Tree so the Canvas overlay appears, then delete via overlay button.
        await tree.getByTestId('tree-node-row').last().click();
        await waitForCanvasReady(ownerPage);
        const overlayDel = ownerPage.getByTestId('inspector-remove-button');
        await expect(overlayDel).toBeVisible({ timeout: 15_000 });
        await overlayDel.click();
        await expect(tree.getByTestId('tree-node-row')).toHaveCount(countBefore, { timeout: 15_000 });

        // A pointer starts a drag. Use keyboard activation for the accessible position chooser.
        const rows = tree.getByTestId('tree-node-row');
        const treeOrder = () => rows.evaluateAll((items) => items.map((item) => [item.dataset.nodeId, item.dataset.depth]));
        const beforeMove = await treeOrder();
        const movableRow = rows.filter({ has: ownerPage.getByTestId('tree-move-button') }).last();
        await expect(movableRow).toBeVisible({ timeout: 15_000 });
        await movableRow.hover();
        await movableRow.getByTestId('tree-move-button').press('Enter');
        const tip = tree.getByTestId('tree-move-tip').first();
        await expect(tip).toBeFocused({ timeout: 10_000 });
        await tip.press('Enter');
        await expect(tip).toHaveCount(0);
        await expect(rows).toHaveCount(countBefore);
        await expect.poll(treeOrder).not.toEqual(beforeMove);

        // Inspector toggle & Fullscreen toggle.
        const inspectToggle = ownerPage.getByTestId('canvas-inspect-toggle');
        await inspectToggle.click();
        await expect(inspectToggle).toHaveAttribute('aria-pressed', 'false');
        await inspectToggle.click();
        await expect(inspectToggle).toHaveAttribute('aria-pressed', 'true');

        await ownerPage.getByTestId('canvas-fullscreen-button').click();
        const exitFs = ownerPage.getByTestId('canvas-exit-fullscreen-button');
        await expect(exitFs).toBeVisible({ timeout: 10_000 });
        await exitFs.click();
        await expect(exitFs).toBeHidden({ timeout: 10_000 });

        // The narrow Canvas keeps preview and publishing actions available with both panels open.
        await waitForDraftSaved(ownerPage);
        if (stage) {
          await ownerPage.setViewportSize({ width: 900, height: 900 });
          await ownerPage.getByTestId('canvas-page-settings').click();
          await expect(settings).toBeVisible();
          for (const id of ['canvas-publish-button', 'canvas-open-preview', 'canvas-share-preview']) {
            const action = ownerPage.getByTestId(id);
            await expect(action).toBeInViewport({ ratio: 1 });
            await action.click({ trial: true });
          }
        }
        // Share preview link -> verify shared link opens in anonymous incognito browser.
        const shareResponsePromise = ownerPage.waitForResponse(
          (res) => res.url().includes('/__mosetta__/preview/share') && res.request().method() === 'POST',
          { timeout: 30_000 },
        );
        await ownerPage.getByTestId('canvas-share-preview').click();
        const shareRes = await shareResponsePromise;
        if (stage) {
          await settings.getByTestId('canvas-settings-close').click();
          if (wideViewport) await ownerPage.setViewportSize(wideViewport);
        }
        expect(shareRes.status()).toBe(200);
        const shareBody = await shareRes.json();
        expect(typeof shareBody.url).toBe('string');
        await expect(ownerPage.locator('[data-test-id="notice"][data-notice-kind="link"]')).toBeVisible({ timeout: 15_000 });

        const sharedContext = await browser.newContext();
        const sharedPage = await sharedContext.newPage();
        try {
          const r = await sharedPage.goto(shareBody.url, { waitUntil: 'networkidle' });
          expect(r?.status()).toBe(200);
          await expect(sharedPage.locator('body')).toContainText(`Lab Heading v1 ${runTag}`, { timeout: 20_000 });
        } finally {
          await sharedContext.close();
        }

        // Publish v1 and verify SSR title + /sitemap.xml inclusion in incognito.
        await publishCurrentDraft(ownerPage, { title: 'UI Lab v1' });
        const anonCheck = await browser.newContext();
        try {
          const livePage = await anonCheck.newPage();
          const res = await livePage.goto(`${siteOrigin}/ui-lab`, { waitUntil: 'networkidle' });
          expect(res?.status()).toBe(200);
          expect(await livePage.title()).toContain(`UI Lab Title ${runTag}`);
          const sm = await anonCheck.request.get(`${siteOrigin}/sitemap.xml`);
          expect(sm.status()).toBe(200);
          expect(await sm.text()).toContain(`${siteOrigin}/ui-lab`);
        } finally {
          await anonCheck.close();
        }

        // Pages search filter + version history + 2-click armed discard draft + clone rev 1 (revert workflow).
        await ownerPage.getByTestId('workbench-nav-pages').click();
        await expect(ownerPage.getByTestId('pages-panel')).toBeVisible({ timeout: 30_000 });

        const searchBar = ownerPage.getByTestId('pages-search-bar');
        await searchBar.fill('uiLab');
        const uiLabRow = ownerPage.locator('li[data-test-id="pages-route"][data-page="uiLab"]');
        await expect(uiLabRow).toBeVisible({ timeout: 15_000 });
        await searchBar.fill('definitely-no-matching-route-xyz');
        await expect(uiLabRow).toHaveCount(0);
        await searchBar.fill('');
        await expect(uiLabRow).toBeVisible({ timeout: 15_000 });

        // Create a throwaway draft and discard it (2-click armed confirm inside Versions modal).
        await uiLabRow.getByTestId('pages-route-new-draft').click();
        await waitForCanvasReady(ownerPage);
        await ownerPage.getByTestId('workbench-nav-pages').click();
        await expect(uiLabRow).toBeVisible({ timeout: 30_000 });
        await uiLabRow.getByTestId('pages-route-versions').click();
        const versionsModal = ownerPage.getByTestId('pages-versions-modal');
        await expect(versionsModal).toBeVisible({ timeout: 15_000 });
        const draftRow = versionsModal.getByTestId('pages-draft-row').first();
        await expect(draftRow).toBeVisible({ timeout: 15_000 });
        const discardBtn = draftRow.getByTestId('pages-row-actions-delete');
        await discardBtn.click(); // Arm
        await discardBtn.click(); // Execute discard
        await expect(draftRow).toBeHidden({ timeout: 20_000 });

        // Discarding the active draft tab may switch back to the read-only live revision canvas;
        // return to Pages panel and open Versions modal on uiLab to clone rev 1 (revert flow).
        if (!(await ownerPage.getByTestId('pages-panel').isVisible().catch(() => false))) {
          await ownerPage.getByTestId('workbench-nav-pages').click();
          await expect(ownerPage.getByTestId('pages-panel')).toBeVisible({ timeout: 30_000 });
        }
        await expect(uiLabRow).toBeVisible({ timeout: 30_000 });
        if (!(await versionsModal.isVisible().catch(() => false))) {
          await uiLabRow.getByTestId('pages-route-versions').click();
          await expect(versionsModal).toBeVisible({ timeout: 15_000 });
        }
        const rev1Row = versionsModal.locator('[data-test-id="pages-publish-row"][data-rev="1"]');
        await expect(rev1Row).toBeVisible({ timeout: 15_000 });
        await expect(ownerPage.getByTestId('pages-panel')).not.toHaveAttribute('data-frozen', 'true', { timeout: 30_000 });
        const cloneResponse = ownerPage.waitForResponse(
          (res) => /\/(forkPageDraft|createPageDraft)$/.test(res.url()) && res.request().method() === 'POST',
          { timeout: 30_000 },
        );
        await rev1Row.getByTestId('pages-row-actions-duplicate').click();
        await cloneResponse;
        await expect(ownerPage.getByTestId('pages-panel')).not.toHaveAttribute('data-frozen', 'true', { timeout: 30_000 }).catch(() => null);
        // Cloning a revision automatically navigates to the new draft canvas; only click "open" if still on Pages panel.
        const canvasAlreadyOpening = await ownerPage.getByTestId('inspector').waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false);
        if (!canvasAlreadyOpening && await ownerPage.getByTestId('pages-panel').isVisible().catch(() => false)) {
          if (!(await versionsModal.isVisible().catch(() => false))) {
            await uiLabRow.getByTestId('pages-route-versions').click();
            await expect(versionsModal).toBeVisible({ timeout: 15_000 });
          }
          const clonedDraft = versionsModal.getByTestId('pages-draft-row').first();
          if (await clonedDraft.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true).catch(() => false)) {
            await clonedDraft.locator('button[data-action="open"]').click({ timeout: 5_000 }).catch(() => null);
          }
        }
        await waitForCanvasReady(ownerPage);
        if (stage) {
          await publishWhileListedInAnotherSession({ browser, ownerPage, ownerCreds, env, siteOrigin });
        } else {
          await publishCurrentDraft(ownerPage, { title: 'UI Lab v2 cloned from r1' });
        }
      });

      await test.step('5. @ui:workbench.canvas.kits-and-media Kits coverage: theme, themeSwitch, video, blog-kit (articleList), i18n-kit (i18n + languages) & /__mosetta__/translate', async () => {
        if (env.target !== 'prod') {
          await ensurePaletteConnectedViaDeepLink(ownerPage, {
            siteOrigin,
            codeOrigin: env.codeOrigin,
            ownerSubdomain: 'blog-kit',
            palette: '@mosetta/blog-kit',
            installPages: false,
          });
          await ensurePaletteConnectedViaDeepLink(ownerPage, {
            siteOrigin,
            codeOrigin: env.codeOrigin,
            ownerSubdomain: 'i18n-kit',
            palette: '@mosetta/i18n-kit',
            installPages: false,
          });
          await ownerPage.goto(`${siteOrigin}/workbench`, { waitUntil: 'domcontentloaded' });
        }
        await ownerPage.getByTestId('workbench-nav-pages').click();
        await ownerPage.getByTestId('pages-panel-create').click();
        const modal = ownerPage.getByTestId('pages-create-modal');
        await expect(modal).toBeVisible({ timeout: 15_000 });
        await modal.getByTestId('pages-create-input').fill('/kits-lab');
        await modal.getByTestId('pages-create-submit').click();
        await expect(modal).toBeHidden({ timeout: 30_000 });

        const settings = ownerPage.getByTestId('canvas-settings');
        const kitChecks = [
          { query: 'theme', matchAttribute: '/theme/', expectedSelector: '[data-action="add-theme"], [data-field="theme.label"]' },
          { query: 'themeSwitch', matchAttribute: 'themeSwitch', expectedSelector: '[data-field="look"]' },
          { query: 'video', matchAttribute: '/video/', expectedSelector: 'input[data-field="src"]' },
          { query: 'articleList', matchAttribute: 'articleList', expectedSelector: 'input[data-field="prefix"]' },
          { query: 'languages', matchAttribute: '/languages/', expectedSelector: '[data-field="names"]' },
          // i18n is a non-visual tool-panel block (no canvas overlay), so insert it last after visual blocks.
          { query: 'i18n', matchAttribute: '/i18n/', expectedSelector: '[data-test-id="i18n-form"]', isTool: true },
        ];

        for (const check of kitChecks) {
          await insertFromBlockPicker(ownerPage, { query: check.query, kind: 'component', matchAttribute: check.matchAttribute });
          await waitForCanvasReady(ownerPage);
          if (check.isTool) {
            await waitForDraftSaved(ownerPage);
            const toolToggle = ownerPage.getByTestId('canvas-tool-toggle').last();
            await expect(toolToggle).toBeVisible({ timeout: 20_000 });
            await toolToggle.click();
            await expect(ownerPage.locator(check.expectedSelector).first()).toBeVisible({ timeout: 20_000 });
            await toolToggle.click();
          } else {
            await openSelectedBlockSettings(ownerPage);
            const mainTab = settings.locator('[data-test-id="canvas-settings-tab"][data-tab="main"]');
            if (await mainTab.isVisible().catch(() => false)) {
              await mainTab.click();
            }
            await expect(settings.locator(check.expectedSelector).first()).toBeVisible({ timeout: 20_000 });
            await settings.getByTestId('canvas-settings-close').click();
          }
        }

        // Verify translation endpoint (prefer connected workbench.translate service, fallback to host /__mosetta__/translate).
        const translateResult = await ownerPage.evaluate(async () => {
          let route = '/__mosetta__/translate';
          try {
            const svcRes = await fetch('/__mosetta__/services', {
              credentials: 'include',
              headers: { accept: 'application/json' },
            });
            if (svcRes.ok) {
              const svcBody = await svcRes.json().catch(() => null);
              const services = Array.isArray(svcBody?.services) ? svcBody.services : [];
              const svc = services.find(
                (s) => typeof s?.brand === 'string' && typeof s?.version === 'string'
                  && typeof s?.workbench?.translate === 'string' && s.workbench.translate.includes('.'),
              );
              if (svc) {
                const [tile, action] = svc.workbench.translate.split('.');
                route = `/api/server-action/${svc.brand}@${svc.version}/${tile}/server/${action}`;
              }
            }
          } catch {
            // fallback to host /__mosetta__/translate
          }
          const res = await fetch(route, {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ from: 'en', to: 'es', items: [{ id: 't1', text: 'Hello world' }] }),
          });
          return { route, status: res.status, body: await res.json().catch(() => null) };
        });
        expect(translateResult.status, `translate route ${translateResult.route} returned ${JSON.stringify(translateResult.body)}`).toBe(200);
        expect(Array.isArray(translateResult.body?.items)).toBe(true);
        expect(translateResult.body.items[0]?.text?.length).toBeGreaterThan(0);

        await publishCurrentDraft(ownerPage, { title: 'Kits lab live' });
      });

      await test.step('6. @ui:workbench.pages.prefabs-lifecycle Prefabs: create, expose open field, update v2, and delete', async () => {
        await ownerPage.getByTestId('workbench-nav-prefabs').click();
        await expect(ownerPage.getByTestId('pages-panel')).toBeVisible({ timeout: 30_000 });
        await ownerPage.getByTestId('pages-panel-create').click();
        const modal = ownerPage.getByTestId('pages-create-modal');
        await expect(modal).toBeVisible({ timeout: 15_000 });
        await modal.getByTestId('pages-create-input').fill('labCard');
        await modal.getByTestId('pages-create-submit').click();
        await expect(modal).toBeHidden({ timeout: 30_000 });

        await insertFromBlockPicker(ownerPage, { query: 'heading', kind: 'component' });
        await waitForCanvasReady(ownerPage);
        const settings = await openSelectedBlockSettings(ownerPage);
        await settings.locator('[data-test-id="canvas-settings-tab"][data-tab="other"]').click();
        const openText = settings.getByTestId('open-field-text');
        await expect(openText).toBeVisible({ timeout: 15_000 });
        await openText.check();
        await settings.getByTestId('canvas-settings-close').click();
        await publishCurrentDraft(ownerPage, { title: 'Lab card v1' });

        // Publishing changes the preview from the consumed draft to the live revision.
        // Wait for that frame to connect before leaving the canvas and opening the next draft.
        await expect(ownerPage.getByTitle('preview: prefab.labCard r1', { exact: true })).toBeVisible({ timeout: 30_000 });
        await waitForCanvasReady(ownerPage);
        // Update v2 and delete prefab.
        await ownerPage.getByTestId('workbench-nav-prefabs').click();
        const prefabRow = ownerPage.locator('li[data-test-id="pages-route"][data-page="labCard"]');
        await expect(prefabRow).toBeVisible({ timeout: 30_000 });
        const cloned = ownerPage.waitForResponse(
          (res) => res.url().endsWith('/createPageDraft') && res.request().method() === 'POST',
          { timeout: 30_000 },
        );
        await prefabRow.getByTestId('pages-route-new-draft').click();
        const cloneResponse = await cloned;
        expect(cloneResponse.status()).toBe(200);
        const draft = await cloneResponse.json();
        expect(draft.ok).toBe(true);
        expect(draft.draftId).toBeTruthy();
        await expect(ownerPage.getByTitle(`preview: prefab.labCard draft ${draft.draftId}`, { exact: true })).toBeVisible({ timeout: 30_000 });
        await waitForCanvasReady(ownerPage);
        await publishCurrentDraft(ownerPage, { title: 'Lab card v2' });

        await ownerPage.getByTestId('workbench-nav-prefabs').click();
        await expect(prefabRow).toBeVisible({ timeout: 30_000 });
        await prefabRow.getByTestId('pages-route-delete').click();
        const delModal = ownerPage.getByTestId('pages-delete-modal');
        await expect(delModal).toBeVisible({ timeout: 15_000 });
        const deletePrefabRes = ownerPage.waitForResponse(
          (res) => res.url().endsWith('/deletePage') && res.request().method() === 'POST',
          { timeout: 30_000 },
        );
        await delModal.getByTestId('pages-delete-confirm').click();
        expect((await deletePrefabRes).status()).toBe(200);
        await expect(delModal).toBeHidden({ timeout: 30_000 });
        await expect(prefabRow).toHaveCount(0, { timeout: 20_000 });
      });

      await test.step('7. @ui:workbench.distributions.playground-and-toggle Tile palettes (/workbench/palettes): block docs playground, disable & re-enable palette, assistant service status', async () => {
        await ownerPage.getByTestId('workbench-nav-distributions').click();
        await expect(ownerPage.getByTestId('distributions')).toBeVisible({ timeout: 30_000 });

        const viewport = ownerPage.viewportSize();
        await ownerPage.setViewportSize({ width: 900, height: 900 });
        await ownerPage.locator('[data-test-id="distribution-card"][data-distribution="@mosetta/ui-kit-react"]').click();
          await ownerPage.locator('[data-test-id="distribution-block"]:is([data-component$="/heading"], [data-component$="/heading/component"])').click();
        const stage = ownerPage.getByTestId('block-stage');
        const form = ownerPage.getByTestId('block-settings-form');
        await inWorkbenchThemes(ownerPage, async (theme) => {
          await expectTextContrast(stage.getByRole('heading', { name: 'Heading', exact: true }));
          await expect(form.locator('select[data-field="level"]')).toHaveValue('2');
          await expectSettingsContrast(form, ['level'], theme);
          for (const variant of ['Default', 'Level 1', 'Level 3', 'Level 4']) {
            const specimen = ownerPage.getByTestId('block-variant').and(ownerPage.locator(`[data-variant="${variant}"]`));
            await specimen.scrollIntoViewIfNeeded();
            await expectTextContrast(specimen.getByRole('heading'));
          }
        });
        await ownerPage.getByTestId('block-page-back').click();
        await ownerPage.getByTestId('distributions-back').click();
        await ownerPage.setViewportSize(viewport);

        // Open @mosetta/blog-kit palette -> inspect articleList block doc playground.
        await expect(ownerPage.getByTestId('workbench-nav-skeleton')).toBeHidden({ timeout: 30_000 }).catch(() => null);
        await ownerPage.locator('[data-test-id="distribution-card"][data-distribution="@mosetta/blog-kit"]').click();
        await expect(ownerPage.locator('[data-test-id="distributions"][data-opened="@mosetta/blog-kit"]')).toBeVisible({ timeout: 20_000 });

        const blockBtn = ownerPage.locator('[data-test-id="distribution-block"][data-component*="articleList"]').first();
        await expect(blockBtn).toBeVisible({ timeout: 20_000 });
        await blockBtn.click();
        await expect(ownerPage.locator('[data-test-id="block-page"][data-block-page="ready"]')).toBeVisible({ timeout: 30_000 });
        await expect(ownerPage.getByTestId('block-stage')).toBeVisible();
        await ownerPage.getByTestId('block-page-back').click();

        // Disable @mosetta/blog-kit (triggers reload), verify off-note, then re-enable (triggers reload).
        const toggleSwitch = ownerPage.getByTestId('palette-toggle-switch');
        await expect(toggleSwitch).toHaveAttribute('aria-checked', 'true', { timeout: 20_000 });
        await toggleSwitch.click();
        await expect(ownerPage.getByTestId('palette-toggle-ask')).toBeVisible({ timeout: 10_000 });
        await Promise.all([
          ownerPage.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => null),
          ownerPage.getByTestId('palette-toggle-off').click(),
        ]);
        await expect(ownerPage.getByTestId('distribution-off-note')).toBeVisible({ timeout: 30_000 });

        const toggleOnSwitch = ownerPage.getByTestId('palette-toggle-switch');
        await expect(toggleOnSwitch).toHaveAttribute('aria-checked', 'false', { timeout: 20_000 });
        await Promise.all([
          ownerPage.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => null),
          toggleOnSwitch.click(),
        ]);
        await expect(ownerPage.getByTestId('palette-toggle-switch')).toHaveAttribute('aria-checked', 'true', { timeout: 30_000 });

        // Return to all palettes and check connected assistant service status.
        await ownerPage.getByTestId('distributions-back').click();
        const assistantCard = ownerPage.locator('[data-test-id="distribution-card"][data-distribution="@mosetta/assistant"]');
        await expect(assistantCard).toBeVisible({ timeout: 20_000 });
        await assistantCard.click();
        await expect(ownerPage.getByTestId('palette-server')).toBeVisible({ timeout: 20_000 });
        await expect(ownerPage.getByTestId('services-state')).toBeVisible({ timeout: 20_000 });
      });

      await test.step('8. @ui:workbench.api.mcp-and-new-address API tab (/workbench/api): inspect /mcp row, MCP form, and New address modal', async () => {
        await ownerPage.getByTestId('workbench-nav-api').click();
        await expect(ownerPage.getByTestId('api-view')).toBeVisible({ timeout: 30_000 });
        const mcpItem = ownerPage.locator('[data-test-id="api-item"][data-address="mcp"]');
        await expect(mcpItem).toBeVisible({ timeout: 20_000 });
        await mcpItem.getByTestId('api-item-edit').click();

        await expect(ownerPage.getByTestId('api-address')).toBeVisible({ timeout: 20_000 });
        await expect(ownerPage.getByTestId('api-address')).toContainText(/Connector for assistants \(MCP\)/i);
        await expect(ownerPage.getByTestId('mcp-form')).toBeVisible({ timeout: 20_000 });
        await expect(ownerPage.getByTestId('mcp-form-tools')).toBeVisible();

        if (await ownerPage.getByTestId('api-back').isVisible().catch(() => false)) {
          await ownerPage.getByTestId('api-back').click();
        } else {
          await ownerPage.keyboard.press('Escape');
          await expect(ownerPage.getByTestId('api-editor-modal')).toBeHidden({ timeout: 10_000 });
        }
        await ownerPage.getByTestId('api-new-open').click();
        await expect(ownerPage.getByTestId('api-new')).toBeVisible({ timeout: 20_000 });
        await expect(ownerPage.getByTestId('api-new-route')).toBeVisible();
        if (await ownerPage.getByTestId('api-new-modal').isVisible().catch(() => false)) {
          await ownerPage.keyboard.press('Escape');
          await expect(ownerPage.getByTestId('api-new-modal')).toBeHidden({ timeout: 10_000 });
        }
      });

      await test.step('9. @ui:workbench.canvas.unified-select @ui:workbench.scopes.create-rename-and-move @ui:workbench.roles.lifecycle-and-in-use-guard @ui:workbench.people.invites-rbac-and-removal Scopes (rename + move page), Roles (edit + ROLE_IN_USE guard + delete), People (revoke pending invite + change existing member role)', async () => {
        // Create scope "Marketing", then rename to "Editorial".
        await ownerPage.getByTestId('workbench-nav-scopes').click();
        await ownerPage.getByTestId('scope-create').click();
        await ownerPage.getByTestId('scope-title').fill('Marketing');
        await ownerPage.getByTestId('scope-save').click();
        const scopeModal = ownerPage.getByTestId('scope-editor-modal');
        if (await scopeModal.isVisible().catch(() => false)) {
          await expect(scopeModal).toBeHidden({ timeout: 30_000 });
          const marketingRow = ownerPage.locator('tr[data-test-id="scope-row"]').filter({ hasText: 'Marketing' });
          await expect(marketingRow).toBeVisible({ timeout: 30_000 });
          await marketingRow.getByTestId('scope-settings').click();
          await expect(scopeModal).toBeVisible({ timeout: 15_000 });
          await ownerPage.getByTestId('scope-title').fill('Editorial');
          await ownerPage.getByTestId('scope-save').click();
          await expect(scopeModal).toBeHidden({ timeout: 30_000 });
          await expect(ownerPage.locator('tr[data-test-id="scope-row"]').filter({ hasText: 'Editorial' })).toBeVisible({ timeout: 30_000 });
        } else {
          await expect(ownerPage.getByRole('heading', { name: 'Marketing', level: 1 })).toBeVisible({ timeout: 30_000 });
          await ownerPage.getByTestId('scope-title').fill('Editorial');
          await ownerPage.getByTestId('scope-save').click();
          await expect(ownerPage.getByRole('heading', { name: 'Editorial', level: 1 })).toBeVisible({ timeout: 30_000 });
        }

        // Move /ui-lab from Common to Editorial scope.
        const pagesListAfterScope = ownerPage.waitForResponse(
          (res) => res.url().endsWith('/listPages') && res.request().method() === 'POST',
          { timeout: 30_000 },
        ).catch(() => null);
        await ownerPage.getByTestId('workbench-nav-pages').click();
        await pagesListAfterScope;
        const uiLabRow = ownerPage.locator('li[data-test-id="pages-route"][data-page="uiLab"]');
        await expect(uiLabRow).toBeVisible({ timeout: 30_000 });
        await uiLabRow.getByTestId('pages-route-move').click();
        const moveModal = ownerPage.getByTestId('pages-move-modal');
        await expect(moveModal).toBeVisible({ timeout: 15_000 });
        const scopeSelectMove = moveModal.getByTestId('pages-move-scope');
        await expect(scopeSelectMove).toBeEnabled({ timeout: 20_000 });
        if (env.target === 'prod') {
          await pickSelectOption(ownerPage, scopeSelectMove, 'Editorial');
        } else {
          const wideViewport = ownerPage.viewportSize();
          await ownerPage.setViewportSize({ width: 900, height: 900 });
          await scopeSelectMove.click();
          const scopeMenu = moveModal.getByRole('listbox');
          await expect(scopeMenu).toBeInViewport({ ratio: 1 });
          const menuBottom = await scopeMenu.evaluate((menu) => menu.getBoundingClientRect().bottom);
          for (const id of ['pages-move-name', 'pages-move-cancel', 'pages-move-confirm']) {
            const field = moveModal.getByTestId(id);
            await expect(field).toBeInViewport({ ratio: 1 });
            expect(await field.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(menuBottom);
          }
          await ownerPage.keyboard.press('Escape');
          await expect(scopeMenu).toBeHidden();
          await expect(moveModal).toBeVisible();
          await expect(scopeSelectMove).toBeFocused();
          await scopeSelectMove.press('Enter');
          await scopeMenu.getByRole('option', { name: 'Editorial', exact: true }).click();
          await expect(scopeMenu).toBeHidden();
          if (wideViewport) await ownerPage.setViewportSize(wideViewport);
        }
        // Retry once if AUTHORIZATION_TTL_MS (10s) cache hasn't picked up the newly created Editorial scope yet.
        for (let attempt = 1; attempt <= 2; attempt++) {
          await moveModal.getByTestId('pages-move-confirm').click();
          const closed = await moveModal.waitFor({ state: 'hidden', timeout: 15_000 }).then(() => true).catch(() => false);
          if (closed) break;
          await ownerPage.waitForTimeout(6_000);
        }
        await expect(moveModal).toBeHidden({ timeout: 30_000 });

        await selectWorkbenchScope(ownerPage, 'Editorial');
        const movedUiLab = ownerPage.locator('li[data-test-id="pages-route"][data-page="uiLab"]');
        const appearedImmediately = await movedUiLab.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true).catch(() => false);
        if (!appearedImmediately) {
          // Wait past AUTHORIZATION_TTL_MS (10s) if the newly created Editorial scope was not yet in the read-side auth cache.
          await ownerPage.waitForTimeout(8_000);
          await ownerPage.reload({ waitUntil: 'domcontentloaded' });
          await selectWorkbenchScope(ownerPage, 'Editorial');
        }
        await expect(movedUiLab).toBeVisible({ timeout: 30_000 });
        await selectWorkbenchScope(ownerPage, 'Common');

        // Create role "Editorial Writer", edit it to add content.edit.
        await ownerPage.getByTestId('workbench-nav-roles').click();
        const roleCreateBtn = ownerPage.getByTestId('role-create');
        const roleCreateLink = ownerPage.getByRole('link', { name: 'Create role' });
        await roleCreateBtn.or(roleCreateLink).waitFor({ state: 'visible', timeout: 30_000 });
        const usesRoleModal = await roleCreateBtn.isVisible().catch(() => false);
        const openRoleCreate = async () => {
          if (usesRoleModal) await roleCreateBtn.click();
          else await roleCreateLink.click();
        };
        await openRoleCreate();
        await expect(ownerPage.getByTestId('workbench-role-page')).toBeVisible({ timeout: 20_000 });
        await ownerPage.getByLabel('Role title').fill('Editorial Writer');
        const opSelect = ownerPage.getByLabel('Operation');
        const capScopeSelect = ownerPage.getByLabel('Capability scope');
        await pickSelectOption(ownerPage, opSelect, 'content.read');
        await pickSelectOption(ownerPage, capScopeSelect, 'Editorial');
        await ownerPage.getByRole('button', { name: 'Add capability' }).click();
        await ownerPage.getByRole('button', { name: 'Save role' }).click();

        if (usesRoleModal) {
          await expect(ownerPage.getByTestId('role-editor-modal')).toBeHidden({ timeout: 30_000 });
          const writerRow = ownerPage.locator('tr[data-test-id="role-row"]').filter({ hasText: 'Editorial Writer' });
          await expect(writerRow).toBeVisible({ timeout: 30_000 });
          await writerRow.getByTestId('role-settings').click();
          await expect(ownerPage.getByTestId('role-editor-modal')).toBeVisible({ timeout: 20_000 });
        } else {
          await expect(ownerPage.getByRole('heading', { name: 'Editorial Writer', level: 1 })).toBeVisible({ timeout: 30_000 });
        }

        // Edit existing role: add content.edit and save.
        await pickSelectOption(ownerPage, ownerPage.getByLabel('Operation'), 'content.edit');
        await pickSelectOption(ownerPage, ownerPage.getByLabel('Capability scope'), 'Editorial');
        await ownerPage.getByRole('button', { name: 'Add capability' }).click();
        await expect(ownerPage.locator('ul.wb-access__rows li')).toHaveCount(2, { timeout: 10_000 });
        const editSaveRes = ownerPage.waitForResponse(
          (res) => res.url().includes('/__mosetta__/members') && res.request().method() === 'POST',
          { timeout: 30_000 },
        );
        await ownerPage.getByRole('button', { name: 'Save role' }).click();
        expect((await editSaveRes).status()).toBe(200);
        if (usesRoleModal) {
          await expect(ownerPage.getByTestId('role-editor-modal')).toBeHidden({ timeout: 20_000 });
        } else {
          await expect(ownerPage.getByTestId('workbench-role-page')).not.toHaveAttribute('data-frozen', 'true', { timeout: 20_000 });
          await ownerPage.locator('a.wb-back').click();
        }

        // Create second role "Editorial Reviewer" for existing-member role change check.
        await expect(ownerPage.getByTestId('workbench-roles')).toBeVisible({ timeout: 20_000 });
        await openRoleCreate();
        await ownerPage.getByLabel('Role title').fill('Editorial Reviewer');
        await pickSelectOption(ownerPage, ownerPage.getByLabel('Operation'), 'content.read');
        await pickSelectOption(ownerPage, ownerPage.getByLabel('Capability scope'), 'Editorial');
        await ownerPage.getByRole('button', { name: 'Add capability' }).click();
        await ownerPage.getByRole('button', { name: 'Save role' }).click();
        if (usesRoleModal) {
          await expect(ownerPage.getByTestId('role-editor-modal')).toBeHidden({ timeout: 30_000 });
          await expect(ownerPage.locator('tr[data-test-id="role-row"]').filter({ hasText: 'Editorial Reviewer' })).toBeVisible({ timeout: 30_000 });
        } else {
          await expect(ownerPage.getByRole('heading', { name: 'Editorial Reviewer', level: 1 })).toBeVisible({ timeout: 30_000 });
        }

        // Create and immediately revoke an invitation without leaving the screen or refreshing.
        await ownerPage.getByTestId('workbench-nav-people').click();
        const invitesBox = ownerPage.getByTestId('project-invitations');
        await expect(invitesBox).toBeVisible({ timeout: 30_000 });
        await expect(invitesBox.getByTestId('invitations-table').or(invitesBox.getByText('No invitations yet.'))).toBeVisible({ timeout: 30_000 });
        const pendingWriter = invitesBox.locator('[data-test-id="invitation-row"][data-state="pending"]')
          .filter({ hasText: 'Editorial Writer' });
        const revokedWriter = invitesBox.locator('[data-test-id="invitation-row"][data-state="revoked"]')
          .filter({ hasText: 'Editorial Writer' });
        const revokeNewInvitation = pendingWriter.getByTestId('invitation-revoke');
        const inviteOpenBtn = ownerPage.getByTestId('invite-open');
        const legacyRolesField = invitesBox.getByLabel('Roles to offer');
        await expect(inviteOpenBtn.or(legacyRolesField)).toBeVisible({ timeout: 30_000 });
        const usesInviteModal = await inviteOpenBtn.isVisible().catch(() => false);
        const createWriterInvitation = async () => {
          const scopeContainer = usesInviteModal ? ownerPage.getByTestId('invite-modal') : invitesBox;
          if (usesInviteModal) {
            await ownerPage.getByTestId('invite-open').click();
            await expect(scopeContainer).toBeVisible({ timeout: 15_000 });
          }
          await pickSelectOption(ownerPage, scopeContainer.getByLabel('Roles to offer'), 'Editorial Writer');
          await ownerPage.keyboard.press('Escape');
          await scopeContainer.getByRole('button', { name: 'Create invitation' }).click();
          await expect(ownerPage.getByTestId('invitation-created')).toBeVisible();
          if (usesInviteModal) {
            await scopeContainer.getByRole('button', { name: 'Dismiss link' }).click();
            await expect(scopeContainer).toBeHidden({ timeout: 10_000 });
          }
          // The notice precedes the refresh. Actions unlock only when members and invitations agree on the revision.
          await expect(pendingWriter).toHaveCount(1);
          await expect(revokeNewInvitation).toBeEnabled();
          await expect(invitesBox.getByText('Reload people and invitations before changing access.')).toHaveCount(0);
        };
        await createWriterInvitation();
        await revokeNewInvitation.click();
        await ownerPage.getByTestId('invitation-revoke-dialog-confirm').click();
        await expect(revokedWriter).toHaveCount(1);
        await expect(pendingWriter).toHaveCount(0);

        await createWriterInvitation();

        // Verify ROLE_IN_USE guard when attempting to delete "Editorial Writer" while invited.
        // Chrome logs a console.error for the intentional HTTP 409 ROLE_IN_USE response.
        ownerDiag.ignorePattern('status of 409');
        await ownerPage.getByTestId('workbench-nav-roles').click();
        await ownerPage.locator('tr[data-test-id="role-row"]').filter({ hasText: 'Editorial Writer' }).getByTestId('role-settings').click();
        await expect(ownerPage.getByTestId('workbench-role-page')).toBeVisible({ timeout: 20_000 });
        await ownerPage.getByRole('button', { name: 'Delete role' }).click();
        const deletion = ownerPage.waitForResponse((response) =>
          new URL(response.url()).pathname === '/__mosetta__/members' && response.request().method() === 'POST');
        await ownerPage.getByTestId('role-delete-dialog-confirm').click();
        const blocked = await deletion;
        expect(blocked.status()).toBe(409);
        expect((await blocked.json()).error.code).toBe('ROLE_IN_USE');
        await expect(ownerPage.locator('p.wb-problem[role="alert"]')).toContainText(/Remove the listed assignments, role inclusions and invitations/i, { timeout: 20_000 });
        await expect(ownerPage.locator('.wb-access__references')).toBeVisible();
        if (usesRoleModal) {
          await ownerPage.keyboard.press('Escape');
          await expect(ownerPage.getByTestId('role-editor-modal')).toBeHidden({ timeout: 10_000 });
        }

        // Revoke the second invitation, then confirm deleting "Editorial Writer" succeeds.
        await ownerPage.getByTestId('workbench-nav-people').click();
        await pendingWriter.getByTestId('invitation-revoke').click();
        await ownerPage.getByTestId('invitation-revoke-dialog-confirm').click();
        await expect(revokedWriter).toHaveCount(2);

        await ownerPage.getByTestId('workbench-nav-roles').click();
        await ownerPage.locator('tr[data-test-id="role-row"]').filter({ hasText: 'Editorial Writer' }).getByTestId('role-settings').click();
        await ownerPage.getByRole('button', { name: 'Delete role' }).click();
        await ownerPage.getByTestId('role-delete-dialog-confirm').click();
        if (usesRoleModal) {
          await expect(ownerPage.getByTestId('role-editor-modal')).toBeHidden({ timeout: 30_000 });
        } else {
          await Promise.race([
            ownerPage.getByText('This role was deleted.').waitFor({ state: 'visible', timeout: 30_000 }).catch(() => null),
            ownerPage.getByTestId('workbench-roles').waitFor({ state: 'visible', timeout: 30_000 }).catch(() => null),
          ]);
          if (await ownerPage.getByText('This role was deleted.').isVisible().catch(() => false)) {
            await ownerPage.locator('a.wb-back').click({ timeout: 5_000 }).catch(() => null);
          }
        }
        await expect(ownerPage.getByTestId('workbench-roles')).toBeVisible({ timeout: 30_000 });
        await expect(ownerPage.locator('tr[data-test-id="role-row"]').filter({ hasText: 'Editorial Writer' })).toHaveCount(0);

        // Invite Editor with "Editorial Reviewer", accept, then Owner assigns Owner/revokes role and removes Editor.
        await ownerPage.getByTestId('workbench-nav-people').click();
        const invitesBox2 = ownerPage.getByTestId('project-invitations');
        await expect(invitesBox2.getByTestId('invitations-table')).toBeVisible({ timeout: 30_000 });
        const inviteContainer2 = usesInviteModal ? ownerPage.getByTestId('invite-modal') : invitesBox2;
        if (usesInviteModal) {
          await ownerPage.getByTestId('invite-open').click();
          await expect(inviteContainer2).toBeVisible({ timeout: 15_000 });
        }
        await pickSelectOption(ownerPage, inviteContainer2.getByLabel('Roles to offer'), 'Editorial Reviewer');
        await ownerPage.keyboard.press('Escape');
        await inviteContainer2.getByRole('button', { name: 'Create invitation' }).click();
        const created2 = ownerPage.getByTestId('invitation-created');
        await expect(created2).toBeVisible({ timeout: 30_000 });
        const inviteHref = await created2.locator('a.wb-access__url').getAttribute('href');
        expect(inviteHref).toBeTruthy();
        if (usesInviteModal) {
          await inviteContainer2.getByRole('button', { name: 'Dismiss link' }).click();
          await expect(inviteContainer2).toBeHidden({ timeout: 15_000 });
        }
        // Let the post-create invitations refresh settle before the second user accepts and advances access revision.
        await expect(
          invitesBox2.locator('[data-test-id="invitation-row"][data-state="pending"]').filter({ hasText: 'Editorial Reviewer' }),
        ).toHaveCount(1, { timeout: 30_000 });

        editorContext = await browser.newContext(
          editorCreds.storageState ? { storageState: editorCreds.storageState } : {},
        );
        const editorPage = await editorContext.newPage();
        await signInWithWorkOs(editorPage, env, editorCreds);
        await acceptInvitationInBrowser(editorPage, inviteHref);
        await editorContext.close();
        editorContext = null;

        // Owner manages existing member roles: assign another role, revoke previous role, remove member.
        await ownerPage.reload({ waitUntil: 'domcontentloaded' });
        await expect(ownerPage.getByTestId('workbench-people')).toBeVisible({ timeout: 30_000 });
        // Let the initial GET /__mosetta__/invitations settle before mutating roles and advancing access revision.
        await expect(ownerPage.getByTestId('invitations-table')).toBeVisible({ timeout: 30_000 });
        const editorCard = ownerPage.locator('tr[data-test-id="person-row"]').filter({ hasNotText: 'Owner' }).first();
        await expect(editorCard).toBeVisible({ timeout: 30_000 });
        await editorCard.getByTestId('person-manage').click();
        await expect(ownerPage.getByTestId('workbench-person')).toBeVisible({ timeout: 20_000 });

        const assignSelect = ownerPage.getByLabel('Role to assign');
        await expect(assignSelect).toBeEnabled({ timeout: 20_000 });
        await pickSelectOption(ownerPage, assignSelect, 'Owner');
        await ownerPage.getByRole('button', { name: 'Assign role' }).click();
        await expect(ownerPage.getByRole('button', { name: 'Revoke role' })).toHaveCount(2, { timeout: 20_000 });
        await ownerPage.getByRole('button', { name: 'Revoke role' }).first().click();
        await expect(ownerPage.getByRole('button', { name: 'Revoke role' })).toHaveCount(1, { timeout: 20_000 });

        await ownerPage.getByRole('button', { name: 'Remove from project' }).click();
        await ownerPage.getByTestId('person-remove-dialog-confirm').click();
        await expect(ownerPage.getByText('This person no longer participates in the project.')).toBeVisible({ timeout: 30_000 });
        if (await ownerPage.getByTestId('person-roles-modal').isVisible().catch(() => false)) {
          await ownerPage.keyboard.press('Escape');
          await expect(ownerPage.getByTestId('person-roles-modal')).toBeHidden({ timeout: 10_000 });
        } else {
          await ownerPage.locator('a.wb-back').click();
        }
        await expect(ownerPage.getByTestId('workbench-people')).toBeVisible({ timeout: 30_000 });
      });

      await test.step('10. @ui:workbench.assistant.feed-and-playground @action:assistant.turn Fullscreen /workbench/assistant: no compact drawer/Cmd+J, default Feed mode, Playground toggle preserving thread, History, and New chat', async () => {
        await ownerPage.getByTestId('workbench-nav-pages').click();
        await expect(ownerPage.getByTestId('pages-panel')).toBeVisible({ timeout: 30_000 });

        // Compact floating drawer and Cmd/Ctrl+J must not open an overlay on Pages.
        await ownerPage.keyboard.press(process.platform === 'darwin' ? 'Meta+j' : 'Control+j');
        await expect(ownerPage.getByTestId('assistant-panel')).toHaveCount(0);

        // Open fullscreen /workbench/assistant via sidebar.
        await ownerPage.getByTestId('workbench-nav-assistant').click();
        const panel = ownerPage.getByTestId('assistant-panel');
        await expect(panel).toBeVisible({ timeout: 30_000 });
        await expect(panel).toHaveAttribute('data-mode', 'feed');
        await expect(ownerPage.getByTestId('assistant-stage')).toHaveCount(0);

        // Send a fast read-only prompt in Feed mode and verify reply + zero error banner.
        await ownerPage.getByTestId('assistant-input').fill('What pages does this site have? Reply in one short sentence.');
        await ownerPage.getByTestId('assistant-send').click();
        await ownerPage.locator('[data-test-id="assistant-panel"][data-working="true"]').waitFor({ state: 'visible', timeout: 15_000 }).catch(() => null);
        await expect(panel).not.toHaveAttribute('data-working', 'true', { timeout: 120_000 });
        await expect(ownerPage.getByTestId('assistant-reply').first()).toBeVisible({ timeout: 20_000 });
        const errBanner = ownerPage.getByTestId('assistant-error');
        expect((await errBanner.count()) === 0 || !(await errBanner.isVisible())).toBe(true);

        // Toggle to Playground and back to Feed — shared thread stays intact.
        const viewport = ownerPage.viewportSize();
        await ownerPage.setViewportSize({ width: 900, height: 900 });
        await ownerPage.getByTestId('assistant-mode-playground').click();
        await expect(panel).toHaveAttribute('data-mode', 'playground');
        await expect(ownerPage.getByTestId('assistant-stage')).toBeVisible({ timeout: 15_000 });
        await expect(ownerPage.getByTestId('assistant-reply').first()).toBeVisible();
        const chat = ownerPage.getByTestId('assistant-chat');
        const newChat = chat.getByTestId('assistant-new');
        const history = chat.getByTestId('assistant-history-open');
        const chatBounds = await chat.boundingBox();
        for (const button of [newChat, history]) {
          await button.click({ trial: true });
          const buttonBounds = await button.boundingBox();
          expect(buttonBounds.x + buttonBounds.width).toBeLessThanOrEqual(chatBounds.x + chatBounds.width);
          expect(await button.evaluate((element) => {
            const target = element.querySelector('span') ?? element;
            const label = document.createRange();
            label.selectNodeContents(target);
            return label.getClientRects().length;
          })).toBe(1);
        }

        await ownerPage.getByTestId('assistant-mode-feed').click();
        await ownerPage.setViewportSize(viewport);
        await expect(panel).toHaveAttribute('data-mode', 'feed');
        await expect(ownerPage.getByTestId('assistant-stage')).toHaveCount(0);
        await expect(ownerPage.getByTestId('assistant-reply').first()).toBeVisible();

        // History tab & New chat.
        await ownerPage.getByTestId('assistant-history-open').click();
        const historyPanel = ownerPage.getByTestId('assistant-history');
        await expect(historyPanel).toBeVisible({ timeout: 20_000 });
        await expect(historyPanel.getByTestId('assistant-history-item').first()).toBeVisible({ timeout: 20_000 });
        await historyPanel.getByRole('button', { name: 'Back' }).click();
        await expect(historyPanel).toBeHidden({ timeout: 10_000 });

        await ownerPage.getByTestId('assistant-new').click();
        await expect(ownerPage.getByTestId('assistant-reply')).toHaveCount(0, { timeout: 15_000 });

        await testInfo.attach('workbench-ui-final.png', {
          body: await ownerPage.screenshot({ fullPage: true }),
          contentType: 'image/png',
        });
      });

      ownerDiag.assertClean('extended workbench UI session');
    } finally {
      if (editorContext) {
        await editorContext.close().catch(() => undefined);
      }
      if (siteCreated) {
        await retireSiteInCabinet(ownerPage, env, subdomain);
      }
      await ownerContext.close().catch(() => undefined);
    }
  });
});

test('Workbench Domains manages a custom hostname and fits both themes', async ({ browser }, testInfo) => {
  const env = loadCanaryEnv();
  test.skip(env.target === 'prod', 'The Domains migration is verified on stage installations.');
  const owner = requireAccount(env.owner, 'owner');
  const context = await browser.newContext(owner.storageState ? { storageState: owner.storageState } : {});
  const page = await context.newPage();
  const subdomain = uniqueSubdomain('e2e-domains');
  const siteOrigin = env.siteOrigin(subdomain);
  const domain = `${subdomain}.example.com`;
  let shouldRetire = false;
  try {
    await signInWithWorkOs(page, env, owner);
    shouldRetire = true;
    await createSiteInCabinet(page, env, subdomain, { retireLeftovers: false });
    await waitForVpsFixture(page, env, siteOrigin);

    const surface = page.getByTestId('workbench-domains');
    const row = surface.getByTestId('workbench-custom-domain').filter({ hasText: domain });
    await test.step('@ui:platform.site.domains-and-portability @ui:workbench.domains.manage-and-read @action:editor.domains.list @action:editor.domains.add @action:editor.domains.verify', async () => {
      await verifyCabinetSiteSettings(page, env, subdomain);
      await page.getByTestId('site-domains-workbench-link').click({ noWaitAfter: true });
      await expect(page).toHaveURL(`${siteOrigin}/workbench/domains`, { timeout: 60_000 });
      await expect(page.getByTestId('workbench-nav-domains')).toHaveAttribute('aria-current', 'page');
      await expect(page.getByTestId('workbench-nav-secrets')).not.toHaveAttribute('aria-current', 'page');
      await expect(surface.getByTestId('workbench-site-address')).toHaveAttribute('href', siteOrigin);
      await expect(surface.getByText('No custom domains connected yet.')).toBeVisible();
      await surface.getByText('Serve blog paths through Vercel').click();
      await expect(surface.getByRole('textbox', { name: 'Vercel rewrite configuration' })).toContainText(`${siteOrigin}/blog`);
      await surface.getByText('Serve blog paths through Vercel').click();
      await surface.getByTestId('workbench-domain-add-open').click();
      const addModal = page.getByTestId('workbench-domain-add-modal');
      await expect(addModal).toBeVisible({ timeout: 15_000 });
      await addModal.getByTestId('workbench-domain-input').fill(domain);
      await addModal.getByTestId('workbench-domain-submit').click();
      await expect(addModal).toBeHidden({ timeout: 20_000 });
      await expect(row.getByText('Pending DNS')).toBeVisible();
      await expect(row.getByTestId('workbench-domain-dns')).toContainText(`_mosetta.${domain}`);
      await row.getByRole('button', { name: 'Verify DNS' }).click();
      await expect(row.getByRole('status')).toContainText(`_mosetta.${domain}`);
      await expect(row.getByText('Pending DNS')).toBeVisible();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(row.getByText('Pending DNS')).toBeVisible();
    });

    await test.step('@ui:workbench.domains.theme-and-layout', async () => {
      await inWorkbenchThemes(page, async (theme) => {
        for (const width of [1440, 900]) {
          await page.setViewportSize({ width, height: 900 });
          const horizontalOverflow = await surface.evaluate((element) => element.scrollWidth - element.clientWidth);
          expect(horizontalOverflow).toBeLessThanOrEqual(1);
          await expectTextContrast(surface.getByRole('heading', { name: 'Domains', exact: true }));
          await expectTextContrast(surface.getByTestId('workbench-site-address'));
          await expectTextContrast(row.getByText('Pending DNS'));
          await expectTextContrast(surface.getByTestId('workbench-domain-add-open'));
          await surface.getByTestId('workbench-domain-add-open').click();
          const addModal = page.getByTestId('workbench-domain-add-modal');
          const field = addModal.getByTestId('workbench-domain-input');
          await field.fill(domain);
          await expectTextContrast(field);
          await expectTextContrast(addModal.getByTestId('workbench-domain-submit'));
          await field.focus();
          await expect(field).toHaveCSS('outline-style', 'none');
          await expect(field).not.toHaveCSS('box-shadow', 'none');
          await page.keyboard.press('Escape');
          await expect(addModal).toBeHidden({ timeout: 10_000 });
          await testInfo.attach(`workbench-domains-${theme}-${width}.png`, { body: await surface.screenshot(), contentType: 'image/png' });
        }
      });
    });

    await test.step('@action:editor.domains.remove', async () => {
      await row.getByTestId('workbench-domain-disconnect').click();
      const disconnectDialog = page.getByTestId('workbench-domain-disconnect-dialog');
      await expect(disconnectDialog).toBeVisible({ timeout: 10_000 });
      await disconnectDialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(row).toBeVisible();
      await row.getByTestId('workbench-domain-disconnect').click();
      await expect(disconnectDialog).toBeVisible({ timeout: 10_000 });
      await disconnectDialog.getByRole('button', { name: 'Disconnect domain' }).click();
      await expect(row).toHaveCount(0);
      await expect(surface.getByText('No custom domains connected yet.')).toBeVisible();
    });

    await test.step('The host restores a disconnected editor on this temporary stage site', async () => {
      const recovery = siteOrigin + '/__mosetta__/distributions/recovery';
      const response = await page.goto(recovery, { waitUntil: 'domcontentloaded' });
      expect(response.status()).toBe(200);
      await expect(page.getByRole('heading', { name: 'Restore Workbench' })).toBeVisible();
      const disabled = await page.evaluate(async () => {
        const path = '/__mosetta__/distributions';
        const policy = await (await fetch(path)).json();
        if (!policy.owner || !Array.isArray(policy.disabled)) return false;
        const result = await fetch(path, {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ disabled: [...policy.disabled, '@mosetta/editor'] }),
        });
        return result.ok && (await result.json()).disabled.includes('@mosetta/editor');
      });
      expect(disabled).toBe(true);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'Restore editor' }).click();
      await expect(page.getByRole('status')).toContainText('enabled', { timeout: 60_000 });
      await page.getByRole('link', { name: 'Open Workbench' }).click();
      await expect(page.getByTestId('workbench-nav-domains')).toBeVisible({ timeout: 60_000 });
    });
  } finally {
    try {
      if (shouldRetire) expect(await retireSiteInCabinet(page, env, subdomain)).toBe(true);
    } finally {
      await context.close();
    }
  }
});
