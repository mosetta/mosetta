import { describe, expect, it } from 'vitest';
import { MemoryRegistry } from '@mosetta/tenancy';
import { ExternalTileHostPolicy } from '../src/palettes';
import {
  EXTERNAL_TILE_HOSTS_PATH,
  handleExternalTileHosts,
  palettesKeyOf,
  providersFor,
} from '../src/platform';
import type { IExternalTileHostsHere } from '../src/platform';

describe('ExternalTileHostPolicy & providersFor', () => {
  it('normalizes valid HTTPS tile host URLs and rejects SSRF targets', () => {
    expect(ExternalTileHostPolicy.normalizeUrl('https://cdn.alice.dev/ui-kit')).toEqual({
      ok: true,
      url: 'https://cdn.alice.dev/ui-kit/',
    });
    expect(ExternalTileHostPolicy.normalizeUrl('https://cdn.alice.dev/ui-kit/index.json?v=1')).toEqual({
      ok: true,
      url: 'https://cdn.alice.dev/ui-kit/',
    });

    for (const bad of [
      '',
      'not-a-url',
      'http://cdn.alice.dev/ui-kit/',
      'https://user:pass@cdn.alice.dev/ui-kit/',
      'https://localhost/ui-kit/',
      'https://127.0.0.1/ui-kit/',
      'https://10.0.0.1/ui-kit/',
      'https://192.168.1.5/ui-kit/',
      'https://169.254.169.254/latest/',
      'https://[::1]/ui-kit/',
      'https://sqld/ui-kit/',
      'https://garage.internal/ui-kit/',
    ]) {
      expect(ExternalTileHostPolicy.normalizeUrl(bad).ok).toBe(false);
    }

    expect(ExternalTileHostPolicy.normalizeUrl('http://localhost:4100/ui-kit', { allowInsecure: true })).toEqual({
      ok: true,
      url: 'http://localhost:4100/ui-kit/',
    });
  });

  it('materializes client-only connectors by default and adds private-code only when explicitly allowed', async () => {
    const registry = new MemoryRegistry();
    const user = await registry.signIn({ issuer: 'https://idp.example', subject: 'u1', login: 'alice' });
    const created = await registry.create({ subdomain: 'shop', owner: { id: user.id }, newcomerLimit: 5 });
    if (!created.ok) throw new Error('expected project');
    const id = created.project.id;

    const first = await registry.externalTileHosts.add(id, { url: 'https://cdn.alice.dev/ui-kit/' });
    const second = await registry.externalTileHosts.add(id, { url: 'https://cdn.bob.dev/widgets/', allowServerActions: true });
    const third = await registry.externalTileHosts.add(id, { url: 'https://cdn.carol.dev/disabled/' });
    if (!first.ok || !second.ok || !third.ok) throw new Error('expected added');
    await registry.externalTileHosts.update(id, third.host.id, { enabled: false });

    const project = (await registry.byId(id))!;
    const template = [
      { name: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://code.example.com/platform/' } },
    ];
    const providers = providersFor(template, project);

    const extFirst = providers.filter((p) => p.source === `ext/${first.host.id}`);
    expect(extFirst.map((p) => p.store)).toEqual(['public-code']);
    expect(extFirst[0].connector).toEqual({ transport: 'web', url: 'https://cdn.alice.dev/ui-kit/' });

    const extSecond = providers.filter((p) => p.source === `ext/${second.host.id}`);
    expect(extSecond.map((p) => p.store)).toEqual(['public-code', 'private-code']);

    const extThird = providers.filter((p) => p.source === `ext/${third.host.id}`);
    expect(extThird).toEqual([]);

    expect(palettesKeyOf(project)).toContain(`ext/${first.host.id}`);
    expect(palettesKeyOf(project)).toContain(`ext/${second.host.id}@srv`);
    expect(palettesKeyOf(project)).not.toContain(`ext/${third.host.id}`);
  });

  it('handles GET / POST / PATCH / DELETE with owner guard and catalog probing', async () => {
    const registry = new MemoryRegistry();
    const user = await registry.signIn({ issuer: 'https://idp.example', subject: 'u1', login: 'alice' });
    const created = await registry.create({ subdomain: 'site1', owner: { id: user.id }, newcomerLimit: 5 });
    if (!created.ok) throw new Error('expected project');
    const projectId = created.project.id;

    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://cdn.alice.dev/ui-kit/index.json') {
        return Promise.resolve(Response.json({ version: 1, palettes: { alice: { latest: '1.0.0', versions: ['1.0.0'] } } }));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    };

    const here: IExternalTileHostsHere = {
      list: () => registry.externalTileHosts.list(projectId),
      add: (input) => registry.externalTileHosts.add(projectId, input),
      update: (id, patch) => registry.externalTileHosts.update(projectId, id, patch),
      remove: (id) => registry.externalTileHosts.remove(projectId, id),
      fetchImpl: fakeFetch,
    };

    // Non-owner can GET but cannot POST.
    const getRes = await handleExternalTileHosts(new Request(`https://site1.example${EXTERNAL_TILE_HOSTS_PATH}`), here, false);
    expect(getRes.status).toBe(200);
    const forbidden = await handleExternalTileHosts(new Request(`https://site1.example${EXTERNAL_TILE_HOSTS_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ url: 'https://cdn.alice.dev/ui-kit/' }),
    }), here, false);
    expect(forbidden.status).toBe(403);

    // Unreachable catalog returns 422.
    const badCatalog = await handleExternalTileHosts(new Request(`https://site1.example${EXTERNAL_TILE_HOSTS_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ url: 'https://cdn.missing.dev/ui-kit/' }),
    }), here, true);
    expect(badCatalog.status).toBe(422);

    // Valid URL adds cleanly.
    const postRes = await handleExternalTileHosts(new Request(`https://site1.example${EXTERNAL_TILE_HOSTS_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ url: 'https://cdn.alice.dev/ui-kit', label: 'Alice' }),
    }), here, true);
    expect(postRes.status).toBe(201);
    const createdBody = await postRes.json() as { host: { id: string; url: string; allowServerActions: boolean } };
    expect(createdBody.host.url).toBe('https://cdn.alice.dev/ui-kit/');
    expect(createdBody.host.allowServerActions).toBe(false);

    // PATCH toggles allowServerActions.
    const patchRes = await handleExternalTileHosts(new Request(`https://site1.example${EXTERNAL_TILE_HOSTS_PATH}`, {
      method: 'PATCH',
      body: JSON.stringify({ id: createdBody.host.id, allowServerActions: true }),
    }), here, true);
    expect(patchRes.status).toBe(200);
    const patchedBody = await patchRes.json() as { host: { allowServerActions: boolean } };
    expect(patchedBody.host.allowServerActions).toBe(true);

    // DELETE removes the host.
    const delRes = await handleExternalTileHosts(new Request(`https://site1.example${EXTERNAL_TILE_HOSTS_PATH}?id=${createdBody.host.id}`, {
      method: 'DELETE',
    }), here, true);
    expect(delRes.status).toBe(200);
    const delBody = await delRes.json() as { hosts: unknown[] };
    expect(delBody.hosts).toEqual([]);
  });
});
