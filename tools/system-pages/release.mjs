#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseBlueprintRef, formatBlueprintRef, parseDepId } from '../../packages/core/src/naming.mjs';
import { findHomepagePlaceholderViolations } from '../lint/checkServiceHomepages.mjs';

const apps = new Set(['cabinet', 'docs', 'landing', 'assistant']);
const versionRe = /^\d+\.\d+\.\d+$/;
const workbenchApp = fileURLToPath(new URL('../../apps/cabinet/pages/', import.meta.url));
const cli = fileURLToPath(new URL('../../packages/cli/bin/mosetta.mjs', import.meta.url));
const digestOf = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function build(app, dist, { palette, project, target, cabinet, api }) {
  if (!target || !cabinet || !api) throw new Error('System build requires --target, --cabinet, and --api');
  const { resolveAutoReleased } = await import('../../packages/cli/src/staticBuild.mjs');
  const targetPath = `palettes/${palette}`;
  const known = await resolveAutoReleased(app, { target, cabinet, api, targetPath, project });
  // Hydrated tiles can resolve package stylesheets from the system project's code store.
  const released = Array.from(known?.ids ?? []).filter((id) => !parseDepId(id)?.subpath?.endsWith('.css'));
  const directory = await mkdtemp(path.join(tmpdir(), 'mosetta-system-css-'));
  try {
    const descriptor = path.join(directory, 'released.json');
    await writeFile(descriptor, JSON.stringify({ released }));
    execFileSync(process.execPath, [
      cli, 'build', '--root', app, '--out', dist, '--target', target, '--cabinet', cabinet,
      '--api', api, '--target-path', targetPath, '--project', project, '--released', descriptor,
    ], { stdio: 'inherit' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function portableBlueprint(document, { palette, version, editorVersion, uiVersion }) {
  const shared = new Map([['@mosetta/editor', editorVersion], ['@mosetta/ui-kit-react', uiVersion]]);
  return JSON.parse(JSON.stringify(document), (key, value) => {
    if ((key !== 'reference' && key !== 'fallback') || typeof value !== 'string') return value;
    const ref = parseBlueprintRef(value);
    if (ref?.pkg === '@mosetta/cabinet') {
      if (palette === ref.pkg) return formatBlueprintRef({ ...ref, version });
      const tile = ref.tile === 'main' ? 'page' : ref.tile === 'fallback' ? 'hostFallback' : null;
      if (!tile) throw new Error(`The shared Workbench cannot use cabinet tile ${value}`);
      return formatBlueprintRef({ ...ref, pkg: '@mosetta/editor', tile, version: editorVersion });
    }
    return ref && ref.facet !== 'prefab' && shared.has(ref.pkg)
      ? formatBlueprintRef({ ...ref, version: shared.get(ref.pkg) }) : value;
  });
}

async function workbenchPages(release) {
  const dirs = (await readdir(workbenchApp, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && /^workbench[A-Za-z]*$/.test(entry.name))
    .map((entry) => entry.name).sort();
  return Promise.all(dirs.map(async (name) => {
    const { live, locked } = await readJson(path.join(workbenchApp, name, 'page.json'));
    if (!locked || !Number.isInteger(live)) throw new Error(`Invalid shared Workbench page: ${name}`);
    const document = await readJson(path.join(workbenchApp, name, 'versions', live + '.json'));
    return { kind: 'pages', name, locked, document: portableBlueprint(document, release) };
  }));
}

function mcpPage(editorVersion) {
  return {
    kind: 'pages', name: 'mcp', locked: true,
    document: {
      id: 'mcp', reference: `@mosetta/editor@${editorVersion}/mcp/server`, pattern: '/mcp',
      endpoint: { kind: 'handler', handler: 'mcp' }, settings: {}, children: [],
    },
  };
}

async function pack(app, dist, palette, version) {
  const directory = path.join(dist, 'public', `${palette}@${version}`);
  const release = await readJson(path.join(directory, 'manifest.json'));
  if (release.pkg !== palette || release.release !== version) throw new Error('Build the matching palette version before packing its pages');
  const [{ version: editorVersion }, { version: uiVersion }] = await Promise.all(['editor', 'ui-kit-react'].map(
    (name) => readJson(fileURLToPath(new URL(`../../packages/${name}/package.json`, import.meta.url))),
  ));
  const files = new Map();
  const module = await import(pathToFileURL(path.join(app, 'system-pages.mjs')).href);
  const declaration = await module.systemPages({
    version,
    editorVersion,
    uiVersion,
    assetUrl(file) {
      const bytes = readFileSync(file);
      const suffix = path.extname(file).toLowerCase();
      if (!/^\.(?:png|jpe?g|webp|svg|avif|gif)$/.test(suffix)) throw new Error(`Unsupported palette image: ${file}`);
      const name = digestOf(bytes) + suffix;
      files.set(name, bytes);
      return 'mosetta-palette-asset:' + name;
    },
  });
  const entries = [...declaration, ...await workbenchPages({ palette, version, editorVersion, uiVersion })];
  entries.push(mcpPage(editorVersion));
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

async function flush(params, { api, plan, bundlePath }) {
  const url = new URL(api);
  if (url.href !== url.origin + '/' || !['api.mosetta.dev', 'api.mosetta.link', 'api.mosetta.org'].includes(url.hostname)
    || url.protocol !== 'https:' || url.port) throw new Error('Use an exact https://api.mosetta.{dev,link,org} origin');
  const token = process.env.MOSETTA_OPERATOR_TOKEN?.trim();
  if (!token) throw new Error('MOSETTA_OPERATOR_TOKEN is required');
  const run = async (input) => {
    const res = await fetch(new URL('/v1/operator/system-pages', url), {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      redirect: 'error', body: JSON.stringify({ ...params, ...input }), signal: AbortSignal.timeout(120_000),
    });
    const result = await res.json().catch(() => null);
    if (!res.ok || result?.ok !== true) {
      const { code = 'UNKNOWN', message } = result?.error ?? {};
      const detail = typeof message === 'string' ? `: ${JSON.stringify(message.slice(0, 400))}` : '';
      throw new Error(`System pages ${input.action} failed (${res.status} ${code})${detail}`);
    }
    return result;
  };
  const preview = await run({ action: 'plan' });
  if (bundlePath) {
    const bytes = await readFile(bundlePath).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (bytes && preview.digest !== digestOf(bytes)) throw new Error('The released pages differ from the packed palette');
  }
  if (plan) return console.log(JSON.stringify(preview));
  console.log(JSON.stringify(await run({ action: 'apply', digest: preview.digest })));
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
  else if (command === 'pack') await pack(app, dist, palette, version);
  else await flush({ site, version }, {
    api: values.api,
    plan: values.plan,
    bundlePath: path.join(dist, 'public', `${palette}@${version}`, 'site-pages.json'),
  });
}
