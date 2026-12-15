import { expect } from '@playwright/test';
import { expectTextContrast } from './contrast.mjs';

async function expectAddressSurface(address, input, suffix) {
  await expect(address).toHaveCSS('overflow', 'hidden');
  await expect(address).toHaveCSS('border-top-style', 'solid');
  await expect(address).toHaveCSS('border-top-width', '1px');
  const radius = await address.evaluate((element) => getComputedStyle(element).borderRadius);
  expect(Number.parseFloat(radius)).toBeGreaterThan(0);
  await expect(input).toHaveCSS('border-radius', radius);
  await expect(input).toHaveCSS('border-top-width', '0px');
  await expect(input).toHaveCSS('box-shadow', 'none');
  await expect(input).toHaveCSS('outline-style', 'none');
  await expect(input).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(suffix).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(address).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
}

export async function verifyCabinetNewSiteLayout(page, env) {
  await page.goto(env.platformOrigin, { waitUntil: 'domcontentloaded' });
  const shell = page.getByTestId('platform-shell');
  const toggle = page.getByTestId('platform-theme-toggle');
  const grid = page.getByTestId('platform-sites');
  const form = grid.getByTestId('cab-new-site');
  const input = form.getByRole('textbox', { name: 'New site' });
  const address = form.getByTestId('cab-new-site-address');
  const suffix = form.getByTestId('cab-new-site-domain');
  await expect(form).toBeVisible();
  await expect(grid.getByRole('article')).toHaveCount(0);
  const initialViewport = page.viewportSize();
  const initialTheme = await shell.getAttribute('data-theme');

  try {
    for (const width of [1440, 900]) {
      await page.setViewportSize({ width, height: 900 });
      for (const theme of ['dark', 'light']) {
        if (await shell.getAttribute('data-theme') !== theme) await toggle.click();
        await expect(shell).toHaveAttribute('data-theme', theme);

        const cardBox = await form.boundingBox();
        const gridBox = await grid.boundingBox();
        expect(cardBox.width, `New site card at ${width}px in ${theme}`).toBeLessThan(gridBox.width * 0.75);
        await expect(suffix).toBeVisible();
        await expectTextContrast(input);
        await expectTextContrast(suffix);

        await input.blur();
        await expectAddressSurface(address, input, suffix);
        await expect(address).toHaveCSS('box-shadow', 'none');
        await input.focus();
        await expect(input).toBeFocused();
        await expectAddressSurface(address, input, suffix);
        await expect(address).not.toHaveCSS('box-shadow', 'none');
      }
    }
  } finally {
    await input.blur();
    if (await shell.getAttribute('data-theme') !== initialTheme) await toggle.click();
    if (initialViewport) await page.setViewportSize(initialViewport);
  }
}
