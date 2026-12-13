import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findRawColorViolations } from '../../../tools/lint/checkThemeColors.mjs';
import {
  REQUIRED_PLATFORM_THEME_TOKENS,
  contrastRatio,
  extractThemeBlocks,
  hueDistance,
  parseCssColor,
  srgbToOklch,
  validateDuiThemeCss,
  validatePlatformTheme,
  validatePlatformThemeCss,
} from '../../../tools/lint/themeHarmony.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');

describe('tools/lint/checkThemeColors', () => {
  it('flags raw hex, rgb, hsl, oklch, named colors, and raw var() fallbacks in CSS', () => {
    const css = [
      '.card {',
      '  background: #ffffff;',
      '  color: rgb(20, 20, 20);',
      '  border-color: hsl(210, 50%, 50%);',
      '  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.2);',
      '  outline-color: oklch(0.6 0.15 240);',
      '  accent-color: blue;',
      '  fill: var(--nc-accent, #2449c9);',
      '}',
    ].join('\n');
    const violations = findRawColorViolations(css, 'packages/editor/tiles/sample.css');
    expect(violations).toHaveLength(7);
    expect(violations.map((v) => v.match)).toEqual([
      '#ffffff',
      'rgb(...)',
      'hsl(...)',
      'rgba(...)',
      'oklch(...)',
      'blue',
      '#2449c9',
    ]);
  });

  it('allows semantic var() tokens, color-mix with vars, transparent, currentColor, and white-space', () => {
    const css = [
      '.card {',
      '  background: var(--nc-surface);',
      '  color: var(--nc-ink);',
      '  border: 1px solid color-mix(in srgb, var(--nc-accent) 24%, transparent);',
      '  outline-color: currentColor;',
      '  white-space: nowrap;',
      '  background-image: url("data:image/svg+xml,%3Csvg stroke=\'%23fff\'/%3E");',
      '}',
    ].join('\n');
    const violations = findRawColorViolations(css, 'packages/editor/tiles/clean.css');
    expect(violations).toEqual([]);
  });

  it('supports explicit mosetta-allow-raw-color annotations and enforces token-only raw colors in token files', () => {
    const allowed = findRawColorViolations(
      '.swatch {\n  /* mosetta-allow-raw-color: demo swatch */\n  background: #ff00aa;\n}\n',
      'apps/example/tiles/swatch.css',
    );
    expect(allowed).toEqual([]);

    const tokenFileCss = [
      '[data-theme="dark"] {',
      '  --nc-bg: #0b0d13;',
      '}',
      '.btn {',
      '  background: #2449c9;',
      '}',
    ].join('\n');
    const tokenViolations = findRawColorViolations(tokenFileCss, 'packages/ui/css/platform-theme.css', {
      isTokenFile: true,
    });
    expect(tokenViolations).toHaveLength(1);
    expect(tokenViolations[0].line).toBe(5);
  });
});

describe('tools/lint/themeHarmony (OKLCH + WCAG AA validator)', () => {
  it('computes accurate contrast ratios and OKLCH coordinates', () => {
    const white = parseCssColor('#ffffff');
    const black = parseCssColor('#000000');
    expect(white).not.toBeNull();
    expect(black).not.toBeNull();
    expect(contrastRatio(white!, black!)).toBeCloseTo(21, 1);

    const gold = srgbToOklch(parseCssColor('#d8b47c')!);
    const blue = srgbToOklch(parseCssColor('#2449c9')!);
    expect(hueDistance(gold.H, blue.H)).toBeGreaterThan(150);
  });

  it('passes real platform-theme.css (dark & light) and styles/theme.css', () => {
    const platformCss = fs.readFileSync(path.join(REPO_ROOT, 'packages/ui/css/platform-theme.css'), 'utf8');
    const result = validatePlatformThemeCss(platformCss);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.themes).toEqual(['dark', 'light']);

    const duiCss = fs.readFileSync(path.join(REPO_ROOT, 'packages/ui/styles/theme.css'), 'utf8');
    const duiResult = validateDuiThemeCss(duiCss);
    expect(duiResult.errors).toEqual([]);
    expect(duiResult.ok).toBe(true);
  });

  it('rejects an unreadable low-contrast theme', () => {
    const platformCss = fs.readFileSync(path.join(REPO_ROOT, 'packages/ui/css/platform-theme.css'), 'utf8');
    const darkTokens = { ...extractThemeBlocks(platformCss).get('dark')! };
    darkTokens['--nc-ink'] = '#1c202d';
    darkTokens['--nc-muted'] = '#202433';

    const res = validatePlatformTheme('dark', darkTokens);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('contrast ink on bg'))).toBe(true);
    expect(res.errors.some((e) => e.includes('contrast muted on bg'))).toBe(true);
  });

  it('rejects a chromatic clash / garish theme (gold accent with blue hover or red on saturated blue)', () => {
    const platformCss = fs.readFileSync(path.join(REPO_ROOT, 'packages/ui/css/platform-theme.css'), 'utf8');
    const darkTokens = { ...extractThemeBlocks(platformCss).get('dark')! };
    darkTokens['--nc-accent-hover'] = '#2449c9';
    darkTokens['--nc-bg'] = '#0022cc';
    darkTokens['--nc-danger'] = '#ff1111';

    const res = validatePlatformTheme('dark', darkTokens);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('accent/accent-hover hue clash'))).toBe(true);
    expect(res.errors.some((e) => e.includes('neutral token --nc-bg'))).toBe(true);
    expect(res.errors.some((e) => e.includes('chromatic clash'))).toBe(true);
  });

  it('rejects an incomplete theme missing required tokens', () => {
    const platformCss = fs.readFileSync(path.join(REPO_ROOT, 'packages/ui/css/platform-theme.css'), 'utf8');
    const lightTokens = { ...extractThemeBlocks(platformCss).get('light')! };
    delete lightTokens['--nc-accent-hover'];

    expect(REQUIRED_PLATFORM_THEME_TOKENS).toContain('--nc-accent-hover');
    const res = validatePlatformTheme('light', lightTokens);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('missing required token --nc-accent-hover'))).toBe(true);
  });
});
