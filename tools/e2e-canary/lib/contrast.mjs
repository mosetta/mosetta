import { expect } from '@playwright/test';

export async function inWorkbenchThemes(page, verify) {
  const shell = page.getByTestId('workbench');
  const toggle = page.getByTestId('workbench-theme-toggle');
  const initial = await shell.getAttribute('data-theme');
  for (const theme of ['dark', 'light']) {
    if (await shell.getAttribute('data-theme') !== theme) await toggle.click();
    await expect(shell).toHaveAttribute('data-theme', theme);
    await verify(theme);
  }
  if (initial === 'dark') await toggle.click();
}

export async function expectTextContrast(locator) {
  await expect(locator).toBeVisible();
  const contrast = await locator.evaluate((element) => {
    const luminance = (channels) => channels.reduce((sum, channel, index) => {
      const srgb = channel / 255;
      const linear = srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
      return sum + linear * [0.2126, 0.7152, 0.0722][index];
    }, 0);
    const pixel = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const channels = (color) => {
      pixel.clearRect(0, 0, 1, 1);
      pixel.fillStyle = color;
      pixel.fillRect(0, 0, 1, 1);
      return [...pixel.getImageData(0, 0, 1, 1).data];
    };
    const foreground = channels(getComputedStyle(element).color);
    for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
      const background = channels(getComputedStyle(ancestor).backgroundColor);
      if (background[3] === 0) continue;
      if (background[3] !== 255) throw new Error('Expected an opaque surface behind the text');
      const foregroundLight = luminance(foreground.slice(0, 3));
      const backgroundLight = luminance(background.slice(0, 3));
      return (Math.max(foregroundLight, backgroundLight) + 0.05) / (Math.min(foregroundLight, backgroundLight) + 0.05);
    }
    throw new Error('No background surface behind the text');
  });
  expect(contrast, `WCAG AA contrast for ${locator}`).toBeGreaterThanOrEqual(4.5);
}

export async function expectSettingsContrast(form, fields, theme) {
  await expectTextContrast(form.locator('textarea[data-field="text"]'));
  for (const mark of ['bold', 'italic', 'link']) {
    await expectTextContrast(form.locator(`[data-inline-mark="${mark}"]`));
  }
  for (const field of fields) {
    const select = form.locator(`select[data-field="${field}"]`);
    await expectTextContrast(select);
    await expect(select).toHaveCSS('appearance', 'auto');
    await expect(select).toHaveCSS('color-scheme', theme);
  }
}
