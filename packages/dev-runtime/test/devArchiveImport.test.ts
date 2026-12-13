import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { gzip, writeTar } from '../../tar/src/tar.mjs';
import { importDevSiteArchive, readInstalledDevArchive } from '../src/devArchiveImport';
import { devContentBacking } from '../src/devArchiveRuntime';
import { acquireDevProfileWriter } from '../src/devProfileWriter';

const encoder = new TextEncoder();
const json = (value: object): Uint8Array => encoder.encode(JSON.stringify(value));
const profileState = (root: string): string => path.join(root, '.mosetta', 'content-profile', 'state');

async function project(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mosetta-unit-archive-'));
  try {
    await writeFile(path.join(root, 'package.json'), json({ name: 'local-checkout', version: '1.0.0' }));
    await run(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

async function archive(root: string, appSql?: string): Promise<void> {
  const entries = [
    { name: 'content/config.json', data: json({ cache: { ignoreQuery: ['utm_source'] } }) },
    { name: 'content/pages/home/page.json', data: json({ live: 1, versions: { 1: 'published' } }) },
    { name: 'content/pages/home/versions/1.json', data: json({ id: 'home', pattern: '/', children: [] }) },
    { name: 'media/logo.svg', data: encoder.encode('<svg xmlns="http://www.w3.org/2000/svg"/>') },
  ];
  if (appSql) entries.push({ name: 'db/app.sql', data: encoder.encode(appSql) });
  const files = entries.map(({ name, data }) => ({ path: name, bytes: data.byteLength, sha256: createHash('sha256').update(data).digest('hex') }));
  const data = json({ format: 'mosetta-site-v1', namespace: 'archived-app', projectId: 'original', subdomain: 'original', palettes: [], hasAppDatabase: Boolean(appSql), files });
  await writeFile(path.join(root, 'archive.tar.gz'), await gzip(writeTar([{ name: 'manifest.json', data }, ...entries])));
}

it('installs an independent local profile without changing the app checkout', () => project(async (root) => {
  await archive(root);
  const config = { namespace: 'local-checkout', cache: { maxAge: 20 } };
  await writeFile(path.join(root, 'config.json'), json(config));
  const stateDir = profileState(root);
  expect(await readInstalledDevArchive(stateDir)).toBeNull();
  const normal = await devContentBacking({ appRoot: root });
  expect(normal.contentBase).toBe(root);

  const results = await Promise.allSettled([importDevSiteArchive(root, 'archive.tar.gz'), importDevSiteArchive(root, 'archive.tar.gz')]);
  expect(results.filter((one) => one.status === 'fulfilled')).toHaveLength(1);
  const installed = await readInstalledDevArchive(stateDir);
  expect(installed?.metadata).toMatchObject({ namespace: 'archived-app', resources: [{ kind: 'pages', name: 'home' }] });
  expect(await readdir(stateDir)).toEqual(['archive']);
  expect(JSON.parse(await readFile(path.join(root, 'config.json'), 'utf8'))).toEqual(config);
  const backing = await devContentBacking({ appRoot: root, contentProfile: { root: 'profile', bootstrap: 'bootstrap', expiresAtMs: 1, stateDir } });
  expect(backing.contentProfile?.stateDir).toBe(path.join(backing.contentBase, 'profile'));
  expect(await (await backing.app.fetch('http://app/config.json')).json()).toEqual({ namespace: 'archived-app', cache: { maxAge: 20, ignoreQuery: ['utm_source'] } });
  expect(await (await backing.app.fetch('http://app/package.json')).json()).toMatchObject({ name: 'local-checkout' });
  expect((await lstat(path.join(backing.contentBase, 'media/logo.svg'))).isFile()).toBe(true);
  await expect(importDevSiteArchive(root, 'archive.tar.gz')).rejects.toThrow('already has an imported site');
}));

it('refuses to publish a partially restored archive when its application database is rejected', () => project(async (root) => {
  await archive(root, 'ATTACH DATABASE \':memory:\' AS other;');
  await expect(importDevSiteArchive(root, 'archive.tar.gz')).rejects.toThrow();
  expect(await readdir(profileState(root))).toEqual([]);
  await archive(root);
  await expect(importDevSiteArchive(root, 'archive.tar.gz')).resolves.toMatchObject({ sourceSubdomain: 'original' });
}));

it('shares the dev writer lock and rejects a symlinked root for a local profile', () => project(async (root) => {
  await archive(root);
  const writer = acquireDevProfileWriter(root);
  try {
    await expect(importDevSiteArchive(root, 'archive.tar.gz')).rejects.toThrow('already has a managed dev writer');
  } finally {
    writer.release();
  }
  await symlink(root, profileState(root), 'dir');
  await expect(importDevSiteArchive(root, 'archive.tar.gz')).rejects.toThrow('Not a local profile directory');
}));
