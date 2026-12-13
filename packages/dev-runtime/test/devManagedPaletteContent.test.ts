import { createContentSchemas } from '@mosetta/content';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import { describe, expect, it } from 'vitest';
import { createMemoryDevRuntime } from '../src/dev-runtime';
import { DevContentCommands } from '../src/devContentCommands';
import type { IState } from '../src/devContentTransport';
import { createMemoryFetcher, createPrefixedMemoryFetcher, toMemoryFileMap } from '../src/memoryFetcher';

const palette = 'example-palette';
const root = 'b'.repeat(64);
const access = { allowServerActions: false };

function release(version: string) {
  const page = (name: string, pattern: string) => ({ kind: 'pages', name, document: {
    id: name, pattern, reference: `${palette}@${version}/heading`, children: [], settings: { text: `${name} ${version}` },
  } });
  return {
    pin: { palette, version }, url: 'https://code.example/',
    pages: new TextEncoder().encode(JSON.stringify({ format: 1, palette, version, entries: [
      page('lockedPage', '/locked'), page('unlockedPage', '/unlocked'),
    ] })),
  };
}

function fixture() {
  const objects = toMemoryFileMap({ 'config.json': '{"namespace":"dev"}' });
  const env = {
    PAGES: createPrefixedMemoryFetcher(objects, 'pages', { writable: true }),
    PREFABS: createPrefixedMemoryFetcher(objects, 'prefabs', { writable: true }),
    APP: createMemoryFetcher(objects, { writable: false }),
  };
  let remembered: IState = { v: 1, root, initialized: true, active: null, resources: [], operations: [] };
  const commands = new DevContentCommands({
    read: () => structuredClone(remembered), write: (state) => {
      remembered = structuredClone(state);
    },
  }, root, env, createContentSchemas(serverSchemaBuilder), { descriptors: () => Promise.resolve([]) }, () => undefined);
  return {
    commands,
    read: (key: string) => {
      const bytes = objects.get(key);
      return bytes ? JSON.parse(new TextDecoder().decode(bytes)) as unknown : null;
    },
  };
}

describe('local managed palette pages', () => {
  it('serves native page offers, install and upgrade over the managed local Workbench routes', async () => {
    const versions = ['1.0.0', '2.0.0'];
    const index = JSON.stringify({ version: 1, palettes: { [palette]: { latest: versions[1], versions } } });
    const files: Record<string, string | Uint8Array> = { 'public/index.json': index, 'private/index.json': '{"version":1,"palettes":{}}' };
    for (const version of versions) {
      const folder = `public/${palette}@${version}`;
      files[`${folder}/manifest.json`] = JSON.stringify({ version: 1, pkg: palette, release: version, entities: [
        { id: `${palette}@${version}/heading/component` },
      ] });
      files[`${folder}/site-pages.json`] = release(version).pages;
    }
    const key = 'b'.repeat(96);
    const runtime = await createMemoryDevRuntime({ files, contentProfile: { bootstrap: key, expiresAtMs: Date.now() + 60_000, root } });
    try {
      const login = await runtime.fetch(`/__mosetta__/dev/session?key=${key}`, { redirect: 'manual' });
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
      const headers = { origin: runtime.origin, cookie, 'content-type': 'application/json' };
      const distributions = '/__mosetta__/distributions';
      const info = await runtime.fetch('/__mosetta__/project', { headers });
      expect(await info.json()).toMatchObject({ editor: true, capabilities: { palettes: distributions } });
      expect(await (await runtime.fetch(distributions, { headers })).json()).toMatchObject({ distributions: [{ namespace: palette }] });
      expect(await (await runtime.fetch(distributions, { method: 'PUT', headers, body: JSON.stringify({ disabled: [palette] }) })).json()).toMatchObject({ disabled: [palette] });
      const restated = await runtime.fetch('/__mosetta__/project', { headers });
      expect(await restated.json()).toMatchObject({ disabledDistributions: [palette] });
      await runtime.fetch(distributions, { method: 'PUT', headers, body: '{"disabled":[]}' });

      const call = (action: string, version: string, placement?: unknown) => runtime.fetch('/__mosetta__/content/commands', {
        method: 'POST', headers, body: JSON.stringify({ action, input: { palette, version, pages: placement } }),
      });
      expect((await call('managedReleaseOffer', 'live')).status).toBe(400);
      expect(await (await call('managedReleaseOffer', '3.0.0')).json()).toMatchObject({ ok: true, pages: null });
      const offer = await (await call('managedReleaseOffer', '1.0.0')).json() as { pages: { digest: string } };
      expect(offer.pages.digest).toMatch(/^[a-f0-9]{64}$/);
      expect(await (await call('managedReleaseInstall', '1.0.0')).json()).toMatchObject({ ok: false, code: 'MISSING_ARTIFACT' });
      const selection = { digest: offer.pages.digest, entries: [{ kind: 'pages', name: 'lockedPage' }] };
      expect(await (await call('managedReleaseInstall', '1.0.0', selection)).json()).toMatchObject({ ok: true, managed: 1 });
      expect(await (await call('managedReleasePlan', '2.0.0')).json()).toMatchObject({ ok: true, managed: 1 });
      expect(await (await call('managedReleaseApply', '2.0.0')).json()).toMatchObject({ ok: true, managed: 1 });
      expect(runtime.content.has('pages/lockedPage/versions/2.json')).toBe(true);
    } finally {
      await runtime.close();
    }
  });

  it('uses the same placement rules, then upgrades only the remaining locked pages', async () => {
    const { commands, read } = fixture();
    const first = release('1.0.0');
    const preview = await commands.reviewPalettePages(first);
    expect(preview.entries).toMatchObject([{ name: 'lockedPage', routeConflict: false }, { name: 'unlockedPage', routeConflict: false }]);
    await expect(commands.applyPalettePages(first, { ...access, selection: { digest: preview.digest, entries: [
      { kind: 'pages', name: 'lockedPage', pattern: '/same' }, { kind: 'pages', name: 'unlockedPage', pattern: '/same' },
    ] } })).rejects.toMatchObject({ code: 'ROUTE_IN_USE' });
    const selection = { digest: preview.digest, entries: [
      { kind: 'pages', name: 'lockedPage', pattern: '/custom-locked' }, { kind: 'pages', name: 'unlockedPage' },
    ] };
    expect(await commands.applyPalettePages(first, { ...access, selection })).toBe(2);
    const target = await commands.target('pages', 'lockedPage');
    if (!target) throw new Error('Expected installed page');
    expect(await commands.fork({ target, source: {} })).toMatchObject({ ok: false, code: 'LOCKED' });
    const copied = await commands.managedCopy({ target, name: 'myCopy', pattern: '/copy' });
    expect(copied).toMatchObject({ ok: true });
    const unlocked = await commands.target('pages', 'unlockedPage');
    if (!unlocked) throw new Error('Expected installed page to unlock');
    expect(await commands.managedDetach({ target: unlocked })).toMatchObject({ ok: true });
    const next = release('2.0.0');
    expect(await commands.applyPalettePages(next, { ...access, dryRun: true })).toBe(1);
    expect(read('pages/lockedPage/page.json')).toMatchObject({ live: 1, locked: true });
    expect(await commands.applyPalettePages(next, access)).toBe(1);
    expect(read('pages/lockedPage/versions/2.json')).toMatchObject({ pattern: '/custom-locked', settings: { text: 'lockedPage 2.0.0' } });
    expect(read('pages/unlockedPage/page.json')).toMatchObject({ live: 1, locked: false });
    expect(read('pages/unlockedPage/versions/2.json')).toBeNull();
    expect(read('pages/myCopy/page.json')).toMatchObject({ live: null });
    if (copied.ok) expect(read(`pages/myCopy/drafts/${copied.draftId as string}.json`)).toMatchObject({ pattern: '/copy', settings: { text: 'lockedPage 1.0.0' } });
  });
});
