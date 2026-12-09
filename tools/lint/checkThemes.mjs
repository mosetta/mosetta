#!/usr/bin/env node
// Validates all registered theme definition files for token completeness,
// WCAG AA contrast, and OKLCH palette harmony.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  validateDuiThemeCss,
  validatePlatformThemeCss,
  validateStorytellingThemeCss,
} from './themeHarmony.mjs';

function main() {
  const argv = process.argv.slice(2);
  const modeIdx = argv.indexOf('--mode');
  const mode = modeIdx >= 0 ? argv[modeIdx + 1] : 'mosetta';
  const cwd = process.cwd();
  const errors = [];

  if (mode === 'mosetta' || mode === 'all') {
    const platformCss = fs.readFileSync(path.resolve(cwd, 'packages/ui/css/platform-theme.css'), 'utf8');
    const platformRes = validatePlatformThemeCss(platformCss);
    errors.push(...platformRes.errors);

    const duiCss = fs.readFileSync(path.resolve(cwd, 'packages/ui/styles/theme.css'), 'utf8');
    const duiRes = validateDuiThemeCss(duiCss);
    errors.push(...duiRes.errors);
  }

  if (mode === 'cloud' || mode === 'all') {
    const landingThemePath = path.resolve(cwd, 'apps/landing/tiles/landing-theme.css');
    if (fs.existsSync(landingThemePath)) {
      const landingCss = fs.readFileSync(landingThemePath, 'utf8');
      const landingRes = validateStorytellingThemeCss(landingCss);
      errors.push(...landingRes.errors);
    }
  }

  if (errors.length > 0) {
    process.stderr.write(`checkThemes failed with ${errors.length} error(s):\n`);
    for (const err of errors) {
      process.stderr.write(`  - ${err}\n`);
    }
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
