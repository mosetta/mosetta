import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const dir = path.dirname(fileURLToPath(import.meta.url));
const target = (process.env.E2E_TARGET ?? 'prod').trim().toLowerCase();
for (const name of [`.env.${target}.local`, '.env.local']) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) continue;
  for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith('\'') && value.endsWith('\''))) {
      value = value.slice(1, -1);
    }
    if (key && !process.env[key]) process.env[key] = value;
  }
}

const report = process.env.MOSETTA_E2E_REPORT;
if (report && (!['stage-cf', 'stage-vps'].includes(target)
    || !['public-front', 'stage-fleet', 'platform-full', 'workbench-ui', 'site-archive'].includes(report))) {
  throw new Error('Invalid stage browser report directory');
}
const results = report ? `test-results/${report}` : 'test-results';
const sensitiveRun = Boolean(report || process.env.E2E_SIGN_IN_SECRET
  || (process.env.CI && (process.env.E2E_OWNER_STORAGE_B64 || process.env.E2E_OWNER_PASSWORD)));

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.mjs',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // Long end-to-end canary flows include cloud container builds and live LLM onboarding turns.
  timeout: 12 * 60 * 1000,
  expect: {
    timeout: 30_000,
  },
  reporter: [
    ['list'],
    ...(process.env.CI && ['stage-cf', 'stage-vps'].includes(target) ? [['./scripts/stageTimings.mjs']] : []),
    ['html', { outputFolder: report ? `playwright-report/${report}` : 'playwright-report', open: 'never' }],
    ['json', { outputFile: report ? `${results}/results.json` : process.env.PLAYWRIGHT_JSON_OUTPUT_NAME || 'test-results/results.json' }],
  ],
  use: {
    browserName: 'chromium',
    testIdAttribute: 'data-test-id',
    headless: process.env.HEADED !== '1',
    viewport: { width: 1440, height: 960 },
    actionTimeout: 30_000,
    navigationTimeout: 45_000,
    // Authenticated traces include HTTP credentials. Keep CI artifacts limited to the result report.
    trace: sensitiveRun ? 'off' : 'retain-on-failure',
    video: sensitiveRun ? 'off' : 'retain-on-failure',
    screenshot: sensitiveRun ? 'off' : 'only-on-failure',
  },
  outputDir: results,
});
