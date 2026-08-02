#!/usr/bin/env node
// Turn a plan JSON into the page content this app renders.
//
//   node scripts/planToPage.mjs <plan.json> [page title]
//
// The plan is DATA, so it lives where all content lives — in a page revision, not in the module
// bundle. Re-run after every plan change; the revision is overwritten in place.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE_NAME = 'map';
const SHARED_SINGLETONS = ['react', 'react-dom', 'scheduler', '@distrojs/di', '@distrojs/runtime'];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function fail(message) {
  process.stderr.write(`planToPage: ${message}\n`);
  process.exit(1);
}

function moduleReference(name) {
  const { namespace } = readJson(path.join(APP_ROOT, 'distro.json'));
  const { version } = readJson(path.join(APP_ROOT, 'package.json'));
  return `_ns_${namespace}_t_component_n_${name}_v_${version.replace(/\./g, '_')}`;
}

function sharedVersions() {
  return Object.fromEntries(SHARED_SINGLETONS.map((name) => [name, { singleton: true }]));
}

function featureOf(raw) {
  return {
    id: raw.id,
    title: raw.title,
    summary: raw.summary ?? '',
    estimateDays: raw.estimateDays ?? 0,
    spentDays: raw.spentDays ?? null,
    status: raw.status ?? 'none',
    wave: raw.wave ?? 0,
    orderInWave: raw.orderInWave ?? 0,
  };
}

function waveOf(raw) {
  return { index: raw.index, title: raw.title, days: raw.days ?? 0, milestone: raw.milestone ?? '' };
}

function pageDocument(plan, title) {
  return {
    id: PAGE_NAME,
    reference: moduleReference('main'),
    pattern: '/',
    ssr: true,
    settings: { versions: { shared: sharedVersions() } },
    children: [{
      id: 'map-1',
      reference: moduleReference('featureMap'),
      children: [],
      settings: {
        title,
        groupBy: 'wave',
        waves: (plan.waves ?? []).map(waveOf),
        features: (plan.features ?? []).map(featureOf),
      },
    }],
  };
}

const source = process.argv[2];
if (!source) fail('usage: node scripts/planToPage.mjs <plan.json> [page title]');
if (!fs.existsSync(source)) fail(`plan file not found: ${source}`);

const plan = readJson(source);
if (!Array.isArray(plan.features)) fail('plan file has no "features" array');

const pageDir = path.join(APP_ROOT, 'pages', PAGE_NAME);
fs.mkdirSync(path.join(pageDir, 'versions'), { recursive: true });
fs.writeFileSync(path.join(pageDir, 'page.json'), `${JSON.stringify({ live: 1, versions: { 1: 'published' } }, null, 2)}\n`);
fs.writeFileSync(
  path.join(pageDir, 'versions', '1.json'),
  `${JSON.stringify(pageDocument(plan, process.argv[3] || 'Feature map'), null, 2)}\n`,
);

process.stdout.write(`planToPage: ${plan.features.length} features, ${(plan.waves ?? []).length} waves → pages/${PAGE_NAME}/versions/1.json\n`);
