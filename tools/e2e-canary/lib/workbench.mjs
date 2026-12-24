import { expect } from '@playwright/test';

/**
 * Wait until the currently open draft in Workbench Canvas has finished autosaving.
 */
export async function waitForDraftSaved(page) {
  const badge = page.getByTestId('canvas-draft-badge').filter({ visible: true });
  await expect(badge).toBeVisible({ timeout: 30_000 });
  // Allow the ~1s autosave debounce to start any pending savePageDraft before checking "saved".
  await page.waitForTimeout(1_500);
  await expect(badge).not.toHaveAttribute('data-saving', 'true', { timeout: 45_000 });
  await expect(badge).toContainText(/saved/i, { timeout: 45_000 });
}

/**
 * Wait until the Canvas overlay inspector is connected to the preview iframe.
 */
export async function waitForCanvasReady(page) {
  await expect(page.getByTestId('inspector').filter({ visible: true })).toHaveAttribute('data-overlay-connected', 'true', { timeout: 45_000 });
}

/**
 * Ensure the Canvas block settings popover is open for the currently selected block.
 * Some blocks (e.g., Image) may auto-open settings on insertion, hiding the inspector settings trigger.
 */
export async function openSelectedBlockSettings(page) {
  const settingsPopover = page.getByTestId('canvas-settings');
  if (!(await settingsPopover.isVisible().catch(() => false))) {
    const settingsBtn = page.getByTestId('inspector-settings-button');
    await expect(settingsBtn).toBeVisible({ timeout: 20_000 });
    await settingsBtn.click();
  }
  await expect(settingsPopover).toBeVisible({ timeout: 20_000 });
  return settingsPopover;
}

/**
 * Insert a component block or published prefab via the Canvas ghost "+" popover.
 */
export async function insertFromBlockPicker(page, { query, kind = 'component', matchAttribute, checkPlacement = false }) {
  await waitForCanvasReady(page);
  const addButton = page
    .locator('[data-test-id="inspector-add-after-button"], [data-test-id="inspector-add-child-after-button"]')
    .first();
  await expect(addButton).toBeVisible({ timeout: 30_000 });
  await addButton.click();

  const popover = page.getByTestId('canvas-insert-popover');
  await expect(popover).toBeVisible({ timeout: 20_000 });

  const before = checkPlacement ? await popover.boundingBox() : null;
  const search = popover.getByTestId('block-picker-search');
  await search.fill(query);

  const row = kind === 'prefab'
    ? popover.locator(`li[data-test-id="palette-prefab-row"]${matchAttribute ? `[data-prefab="${matchAttribute}"]` : ''}`).first()
    : popover.locator(`li[data-test-id="palette-item-row"]${matchAttribute ? `[data-component*="${matchAttribute}"]` : ''}`).first();

  await expect(row).toBeVisible({ timeout: 25_000 });
  if (checkPlacement) {
    const after = await popover.boundingBox();
    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    expect(Math.abs(after.y - before.y)).toBeLessThan(2);
    expect(Math.abs(after.x - before.x)).toBeLessThan(2);
  }
  await row.click();
  await expect(popover).toBeHidden({ timeout: 20_000 });
}

/**
 * Publish the currently open draft via Canvas ActionBar -> Publish Modal.
 * If expectError is true, asserts the publish modal surfaces an error instead of closing.
 */
export async function publishCurrentDraft(page, { title, expectError = false } = {}) {
  await waitForDraftSaved(page);
  const publishBtn = page.getByTestId('canvas-publish-button').filter({ visible: true });
  await expect(publishBtn).toBeEnabled({ timeout: 30_000 });
  await publishBtn.click();

  const modal = page.getByTestId('publish-modal');
  await expect(modal).toBeVisible({ timeout: 15_000 });
  if (title) {
    await modal.getByTestId('publish-modal-title').fill(title);
  }
  await modal.getByTestId('publish-modal-confirm').click();

  if (expectError) {
    const err = modal.getByTestId('publish-modal-error');
    await expect(err).toBeVisible({ timeout: 30_000 });
    const message = await err.innerText();
    await modal.getByTestId('publish-modal-cancel').click();
    await expect(modal).toBeHidden({ timeout: 15_000 });
    return { ok: false, error: message };
  }

  await expect(modal).toBeHidden({ timeout: 45_000 });
  return { ok: true };
}

/**
 * Pick an option from either a unified @mosetta/ui Select combobox or a legacy native <select>.
 */
export async function pickSelectOption(page, trigger, valueOrLabel) {
  await expect(trigger).toBeVisible({ timeout: 20_000 });
  const role = await trigger.getAttribute('role');
  if (role === 'combobox') {
    await trigger.click();
    const menu = page.locator('[data-select-menu]');
    await expect(menu).toBeVisible({ timeout: 15_000 });
    const options = menu.locator('[role="option"]');
    const items = await options.evaluateAll((els) => els.map((el) => ({
      value: el.getAttribute('data-value') ?? '',
      label: el.textContent?.trim() ?? '',
    })));
    const target = valueOrLabel.toLowerCase();
    const found = items.find((opt) => opt.value.toLowerCase() === target || opt.label.toLowerCase() === target)
      ?? items.find((opt) => opt.label.toLowerCase().includes(target));
    if (!found) {
      throw new Error(`Select option "${valueOrLabel}" not found. Available: ${items.map((o) => `${o.label}(${o.value})`).join(', ')}`);
    }
    const isMulti = (await menu.locator('[role="listbox"][aria-multiselectable="true"]').count()) > 0;
    await menu.locator(`[role="option"][data-value=${JSON.stringify(found.value)}]`).first().click();
    if (!isMulti) {
      await expect(menu).toBeHidden({ timeout: 10_000 });
    }
    return found.value;
  }
  const options = await trigger.locator('option').evaluateAll((els) => els.map((el) => ({ value: el.value, label: el.textContent?.trim() ?? '' })));
  const target = valueOrLabel.toLowerCase();
  const found = options.find((opt) => opt.value.toLowerCase() === target || opt.label.toLowerCase() === target)
    ?? options.find((opt) => opt.label.toLowerCase().includes(target));
  if (!found) {
    throw new Error(`Select option "${valueOrLabel}" not found. Available: ${options.map((o) => `${o.label}(${o.value})`).join(', ')}`);
  }
  await trigger.selectOption(found.value);
  return found.value;
}

/**
 * Select a resource scope by visible label or value in the Workbench sidebar scope picker.
 */
export async function selectWorkbenchScope(page, scopeTitle) {
  const picker = page.getByTestId('workbench-scope-picker');
  const trigger = picker.locator('[role="combobox"], select').first();
  const picked = await pickSelectOption(page, trigger, scopeTitle);
  await page.waitForURL((url) => url.searchParams.get('scope') === picked || (picked === 'common' && !url.searchParams.has('scope')), { timeout: 15_000 }).catch(() => null);
  return picked;
}

/**
 * Configure sealed secrets and plain settings through Workbench's `/workbench/secrets` view.
 */
export async function setSiteSecretsInWorkbench(page, siteOrigin, entries) {
  const section = page.getByTestId('site-secrets');
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await page.goto(`${siteOrigin}/workbench/secrets`, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch((err) => {
      if (attempt === 2) throw err;
    });
    const visible = await section.waitFor({ state: 'visible', timeout: 30_000 }).then(() => true).catch(() => false);
    if (visible) break;
    if (attempt === 2) {
      await expect(section).toBeVisible({ timeout: 30_000 });
    }
  }

  for (const entry of entries) {
    const createBtn = page.getByTestId('site-secret-create');
    if (await createBtn.isVisible().catch(() => false)) {
      await createBtn.click();
      await expect(page.getByTestId('site-secret-modal')).toBeVisible({ timeout: 15_000 });
    }
    await page.getByTestId('site-secret-name').fill(entry.name);
    await page.getByTestId('site-secret-value').fill(entry.value);
    const sealedBox = page.getByTestId('site-secret-sealed');
    if (entry.secret) {
      await sealedBox.check();
    } else {
      await sealedBox.uncheck();
    }
    await page.getByTestId('site-secret-save').click();
    const row = page.locator(`li[data-test-id="site-secret"][data-name="${entry.name}"]`);
    await expect(row).toBeVisible({ timeout: 30_000 });
    if (entry.secret) {
      await expect(row.getByTestId('site-secret-sealed-badge')).toBeVisible();
      await expect(row).not.toContainText(entry.value);
    } else {
      await expect(row.getByTestId('site-secret-plain-value')).toContainText(entry.value);
    }
  }
}

/**
 * Connects a decentralized same-instance palette via `/workbench/palettes/new` Install Deep-link
 * when it is not already present on the site's tile palettes list.
 */
export async function ensurePaletteConnectedViaDeepLink(page, {
  siteOrigin,
  codeOrigin,
  ownerSubdomain,
  palette,
  installPages = false,
}) {
  await page.goto(`${siteOrigin}/workbench`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('workbench-nav-distributions').click();
  await expect(page.getByTestId('distributions')).toBeVisible({ timeout: 30_000 });
  const card = page.locator(`[data-test-id="distribution-card"][data-distribution="${palette}"]`);
  if (await card.isVisible().catch(() => false)) return false;

  const catalogUrl = `${codeOrigin}/projects/${ownerSubdomain}/`;
  const deepLink = `${siteOrigin}/workbench/palettes/new?${new URLSearchParams({ catalog: catalogUrl, palette }).toString()}`;
  await page.goto(deepLink, { waitUntil: 'domcontentloaded' });
  const review = page.getByTestId('external-tile-host-review');
  await expect(review).toBeVisible({ timeout: 45_000 });
  if (!installPages) {
    const checkboxes = review.getByTestId('palette-install-content-include');
    const count = await checkboxes.count();
    for (let i = 0; i < count; i++) {
      if (await checkboxes.nth(i).isChecked()) {
        await checkboxes.nth(i).uncheck();
      }
    }
  }
  await review.getByTestId('external-tile-host-install').click();
  await expect(review.getByTestId('external-tile-host-installed')).toBeVisible({ timeout: 45_000 });
  return true;
}
