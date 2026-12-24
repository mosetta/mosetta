#!/usr/bin/env node
import { flush } from './flush.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { sharedPages, sharedVersions } from './shared.mjs';
import { parseDepId } from '../../packages/core/src/naming.mjs';
import { findHomepagePlaceholderViolations } from '../lint/checkServiceHomepages.mjs';

const apps = new Set(['platform', 'docs', 'landing', 'assistant']);
const versionRe = /^\d+\.\d+\.\d+$/;
const cli = fileURLToPath(new URL('../../packages/cli/bin/mosetta.mjs', import.meta.url));
const digestOf = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function build(app, dist, { palette, project, target, cabinet, api }) {
  if (!target || !cabinet || !api) throw new Error('System build requires --target, --cabinet, and --api');
  const { resolveAutoReleased } = await import('../../packages/cli/src/staticBuild.mjs');
  const targetPath = palette === '@mosetta/platform' ? 'platform' : `palettes/${palette}`;
  const known = await resolveAutoReleased(app, { target, cabinet, api, targetPath, project });
  // Hydrated tiles can resolve package stylesheets from the system project's code store.
  const released = Array.from(known?.ids ?? []).filter((id) => !parseDepId(id)?.subpath?.endsWith('.css'));
  const directory = await mkdtemp(path.join(tmpdir(), 'mosetta-system-css-'));
  try {
    const descriptor = path.join(directory, 'released.json');
    await writeFile(descriptor, JSON.stringify({ released }));
    execFileSync(process.execPath, [
      cli, 'build', '--root', app, '--out', dist, '--target', target, '--cabinet', cabinet,
      '--api', api, '--target-path', targetPath, '--project', project, '--released', descriptor, '--no-showcase',
    ], { stdio: 'inherit' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function pack(app, dist, palette, version, cabinetOrigin) {
  const directory = path.join(dist, 'public', `${palette}@${version}`);
  const release = await readJson(path.join(directory, 'manifest.json'));
  if (release.pkg !== palette || release.release !== version) throw new Error('Build the matching palette version before packing its pages');
  const { editorVersion, uiVersion, workbench } = await sharedVersions(app);
  const files = new Map();
  const module = await import(pathToFileURL(path.join(app, 'system-pages.mjs')).href);
  const resolvedCabinet = (cabinetOrigin ?? process.env.MOSETTA_CABINET ?? '').trim().replace(/\/+$/, '') || undefined;
  const domain = resolvedCabinet ? new URL(resolvedCabinet).hostname.replace(/^platform\./, '') : undefined;
  const declaration = await module.systemPages({
    version,
    editorVersion,
    uiVersion,
    ...(domain ? { domain } : {}),
    ...(resolvedCabinet ? { cabinetOrigin: resolvedCabinet } : {}),
    assetUrl(file) {
      const bytes = readFileSync(file);
      const suffix = path.extname(file).toLowerCase();
      if (!/^\.(?:png|jpe?g|webp|svg|avif|gif)$/.test(suffix)) throw new Error(`Unsupported palette image: ${file}`);
      const name = digestOf(bytes) + suffix;
      files.set(name, bytes);
      return 'mosetta-palette-asset:' + name;
    },
  });
  const entries = [...declaration, ...sharedPages({ editorVersion, workbench })];
  entries.sort((a, b) => `${a.kind}/${a.name}`.localeCompare(`${b.kind}/${b.name}`));
  if (new Set(entries.map((entry) => `${entry.kind}/${entry.name}`)).size !== entries.length) {
    throw new Error('A system page is declared more than once');
  }
  const routes = entries.filter((entry) => entry.kind === 'pages').map((entry) => entry.document.pattern);
  if (!routes.includes('/') || new Set(routes).size !== routes.length) throw new Error('Expected unique system routes and a home page');
  const homeEntry = entries.find((entry) => entry.kind === 'pages' && entry.document.pattern === '/');
  if (homeEntry) {
    const placeholderViolations = findHomepagePlaceholderViolations(JSON.stringify(homeEntry.document), `${palette}/home`);
    if (placeholderViolations.length > 0) {
      throw new Error(placeholderViolations.map((v) => v.message).join('; '));
    }
  }
  if (files.size) {
    const assets = path.join(directory, 'site-assets');
    await mkdir(assets, { recursive: true });
    for (const [name, bytes] of files) await writeFile(path.join(assets, name), bytes);
  }
  const bundle = JSON.stringify({ format: 1, palette, version, entries }) + '\n';
  await writeFile(path.join(directory, 'site-pages.json'), bundle);
  // The static build's loose page files are outside the palette's write scope.
  await rm(path.join(dist, 'public', 'pages'), { recursive: true, force: true });
  console.log(`Packed ${entries.length} system documents in ${palette}@${version}`);
}

const { values, positionals } = parseArgs({
  allowPositionals: true, options: { app: { type: 'string' }, dist: { type: 'string' }, api: { type: 'string' },
    cabinet: { type: 'string' }, target: { type: 'string' }, plan: { type: 'boolean' },
    version: { type: 'string' }, help: { type: 'boolean' } },
});
if (values.help || positionals.length === 0) {
  console.log('release.mjs build --app <dir> --target <name> --cabinet <origin> --api <origin> [--dist <dir>]\n'
    + 'release.mjs pack --app <dir> [--dist <dir>]\nrelease.mjs flush --app <dir> --api <origin> [--version <released-version>] [--plan]');
} else {
  const [command] = positionals;
  if (positionals.length !== 1 || !values.app || !['build', 'pack', 'flush'].includes(command)) {
    throw new Error('Expected build, pack, or flush and --app');
  }
  const app = path.resolve(values.app);
  const { name: palette, version: packageVersion } = await readJson(path.join(app, 'package.json'));
  const site = typeof palette === 'string' ? palette.replace(/^@mosetta\//, '') : '';
  const version = values.version ?? packageVersion;
  if (!apps.has(site) || palette !== '@mosetta/' + site || !versionRe.test(version)) throw new Error('Unknown system palette or version');
  const dist = path.resolve(app, values.dist ?? 'dist');
  if (command === 'build') await build(app, dist, { palette, project: site, ...values });
  else if (command === 'pack') await pack(app, dist, palette, version, values.cabinet);
  else await flush({ site, version }, {
    api: values.api,
    plan: values.plan,
    bundlePath: path.join(dist, 'public', `${palette}@${version}`, 'site-pages.json'),
  });
}
