import { expect } from '@playwright/test';

/**
 * Retire any leftover `e2e-*` canary sites on the test owner's account so newcomer quota (0/1) is free.
 */
export async function retireLeftoverCanarySites(page, env) {
  if (env.pooled) return;
  await page.goto(`${env.platformOrigin}/`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.cab-who:not(.cab-who--skeleton)')).toBeVisible({ timeout: 30_000 });
  await page.locator('article.cab-card, .cab-quiet, [data-test-id="cab-new-site"]').first().waitFor({ state: 'visible', timeout: 20_000 }).catch(() => null);
  const leftoverCards = page.locator('article.cab-card[data-project^="e2e-"]');
  const leftoverCount = await leftoverCards.count();
  for (let i = 0; i < leftoverCount; i++) {
    const leftoverHost = await leftoverCards.nth(0).getAttribute('data-project');
    const leftoverSub = leftoverHost?.split('.')[0];
    if (leftoverSub && leftoverSub.startsWith('e2e-')) {
      await retireSiteInCabinet(page, env, leftoverSub);
    }
  }
}

/**
 * Create a new shared site from Cabinet Home and wait until its card is active.
 */
export async function createSiteInCabinet(page, env, subdomain, { retireLeftovers = true } = {}) {
  const host = env.siteHost(subdomain);
  await page.goto(`${env.platformOrigin}/`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.cab-who:not(.cab-who--skeleton)')).toBeVisible({ timeout: 30_000 });
  await page.locator('article.cab-card, .cab-quiet, [data-test-id="cab-new-site"]').first().waitFor({ state: 'visible', timeout: 20_000 }).catch(() => null);

  const form = page.getByTestId('cab-new-site');
  if (retireLeftovers && (await form.count()) === 0) {
    await retireLeftoverCanarySites(page, env);
    await page.goto(`${env.platformOrigin}/`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.cab-who:not(.cab-who--skeleton)')).toBeVisible({ timeout: 30_000 });
  }
  try {
    await expect(form).toBeVisible({ timeout: 20_000 });
  } catch (error) {
    const state = await page.evaluate(() => ({
      quota: document.querySelector('header.cab-page-header')?.textContent?.trim() ?? null,
      notice: [...document.querySelectorAll('p.cab-quiet')].map((element) => element.textContent?.slice(0, 160)),
      temporarySites: [...document.querySelectorAll('article.cab-card[data-project^="e2e-"]')]
        .map((element) => element.getAttribute('data-project')),
    })).catch(() => undefined);
    throw new Error(`The Cabinet site creation form did not appear (${JSON.stringify(state)})`, { cause: error });
  }
  await form.locator('#cab-new-subdomain').fill(subdomain);
  await form.getByRole('button', { name: /Create the site/i }).click();

  const card = page.locator(`article.cab-card[data-project="${host}"]`);
  await expect(card).toBeVisible({ timeout: 150_000 });
  await expect(card.getByRole('link', { name: 'Open the editor' })).toBeVisible({ timeout: 150_000 });
  return { host, origin: env.siteOrigin(subdomain) };
}

/** Wait for the VPS fixture's on-demand certificate and public route before opening its Workbench. */
export async function waitForVpsFixture(page, env, origin) {
  if (env.target !== 'stage-vps') return;
  await expect.poll(async () => {
    try {
      const response = await page.request.get(origin, { maxRedirects: 0, timeout: 55_000 });
      const status = response.status();
      await response.dispose();
      return `HTTP ${status}`;
    } catch (error) {
      return error instanceof Error ? error.message.split('\n')[0] : String(error);
    }
  }, { message: `New VPS site is reachable over HTTPS at ${origin}`, timeout: 100_000 }).toMatch(/^HTTP [23]\d\d$/);
}

/** Verify Cabinet settings handoffs for Secrets and Domains. */
export async function verifyCabinetSiteSettings(page, env, subdomain) {
  await page.goto(`${env.platformOrigin}/sites/${encodeURIComponent(subdomain)}/secrets`, { waitUntil: 'domcontentloaded' });
  const moved = page.getByTestId('site-secrets-moved');
  await expect(moved).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('site-secret-form')).toHaveCount(0);
  await expect(page.getByTestId('site-secrets-workbench-link')).toHaveAttribute('href', `https://${env.siteHost(subdomain)}/workbench/secrets`);

  await expect(page.locator('[data-test-id="site-settings-tab"][aria-current="page"]')).toHaveCount(0);
  await page.getByRole('link', { name: 'Your domain', exact: true }).click();
  const handoff = page.getByTestId('site-domains-workbench-link');
  if (env.target === 'prod') {
    // The production canary can run before the domain settings migration is deployed there.
    const legacy = page.getByTestId('site-domain');
    await expect(handoff.or(legacy)).toBeVisible();
    if (await legacy.isVisible()) {
      await expect(legacy.locator('textarea')).toContainText(env.siteHost(subdomain));
      return;
    }
  }
  await expect(handoff).toHaveAttribute('href', `${env.siteOrigin(subdomain)}/workbench/domains`);
  await expect(page.locator('[data-test-id="site-settings-tab"][aria-current="page"]')).toHaveAttribute('data-tab', 'domain');
}

/**
 * Retire (remove) a canary site through Cabinet Home UI so quota is returned.
 * Best-effort safe for `finally` blocks: returns boolean without masking an earlier test failure.
 */
export async function retireSiteInCabinet(page, env, subdomain) {
  const host = env.siteHost(subdomain);
  try {
    await page.goto(`${env.platformOrigin}/`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.cab-who:not(.cab-who--skeleton)')).toBeVisible({ timeout: 30_000 });
    const card = page.locator(`article.cab-card[data-project="${host}"]`);
    // Wait briefly for cards to finish rendering after account load.
    await page.locator('article.cab-card, .cab-quiet, [data-test-id="cab-new-site"]').first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => null);
    if ((await card.count()) === 0) return true;

    const removeBtn = card.getByTestId('site-remove');
    if ((await removeBtn.count()) === 0) return false;
    await removeBtn.click();

    const dialog = page.getByTestId('site-remove-dialog');
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await dialog.getByTestId('site-remove-name').fill(subdomain);
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (!(await dialog.isVisible())) break;
      try {
        await dialog.getByTestId('site-remove-confirm').click();
      } catch (error) {
        if (await dialog.isVisible()) throw error;
        break;
      }
      const closed = await dialog.waitFor({ state: 'hidden', timeout: 25_000 }).then(() => true).catch(() => false);
      if (closed) break;
      if (attempt < 3) await page.waitForTimeout(3_000);
    }
    await expect(dialog).toBeHidden({ timeout: 30_000 });
    // Card disappears or transitions out of active state.
    await expect(card.getByRole('link', { name: 'Open the editor' })).toBeHidden({ timeout: 60_000 });
    return true;
  } catch (error) {
    console.warn(`[canary cleanup] Failed to retire ${host}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
