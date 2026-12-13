import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { mediaReference } from '@mosetta/content/media';
import type { IDevSiteArchiveMetadata } from '@mosetta/host-platform/site-archive';
import { DRAFT_ACCESS_HEADER, IDENTITY_HEADER } from '@mosetta/server-action/core';
import { handleDevArchivedMedia } from '../src/devArchivedMedia';
import { DEV_CONTENT_BOOTSTRAP_PATH, DEV_CONTENT_COOKIE, DEV_CONTENT_PROFILE, DevContentProject } from '../src/devContent';
import { serveDev } from '../src/devServer';
import { stateFor } from '../src/devServerStorage';
import type { IDevEnv } from '../src/devServerTypes';
import { createMemoryFetcher } from '../src/memoryFetcher';
import { openNodeSqlStorage } from '../src/nodeSqlStorage';

const origin = 'http://dev.mosetta.local';
const pixels = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tKsAAAAASUVORK5CYII=', 'base64',
));
const publicAsset = {
  resourceId: '4a5b74d0-2461-46f8-b1b7-5799f9bca621',
  incarnation: 'bbfffe6e-59d9-4bf9-845c-481c6e7c3655',
  contentType: 'image/png',
  size: pixels.byteLength,
  sha256: createHash('sha256').update(pixels).digest('hex'),
  scopeId: 'common',
  isPublic: true,
};
const privateAsset = {
  ...publicAsset,
  resourceId: '12da771e-16b1-42b9-aff1-84b4e3226e04',
  scopeId: 'restricted',
  isPublic: false,
};
const archive: IDevSiteArchiveMetadata = {
  version: 1,
  namespace: 'archive-test',
  managedMedia: [publicAsset, privateAsset],
  scopes: [{ id: 'restricted', title: 'Restricted', description: '', revision: 1 }],
  roles: [],
  resources: [],
  memory: [],
  disabledDistributions: [],
  palettes: [],
};

function request(pathname: string, init?: RequestInit): Request {
  return new Request(new URL(pathname, origin), init);
}

function fixture(override?: Partial<IDevEnv>) {
  const files = createMemoryFetcher({ [publicAsset.resourceId]: pixels, [privateAsset.resourceId]: pixels });
  const fetch = vi.fn(files.fetch.bind(files));
  const env: IDevEnv = {
    DEFAULT_PROVIDER_ORIGIN: origin,
    DEV_CONTENT_PROFILE,
    DEV_CONTENT_ROOT: '1'.repeat(64),
    DEV_CONTENT_BOOTSTRAP: '2'.repeat(96),
    DEV_CONTENT_BOOTSTRAP_EXPIRES: String(Date.now() + 60_000),
    DEV_ARCHIVE: archive,
    DEV_ARCHIVE_MEDIA: { fetch },
    FILES: createMemoryFetcher({}),
    ...override,
  };
  return { env, fetch };
}

describe('dev archived canonical media', () => {
  it('serves published bytes to an anonymous browser and through the SSR local fetcher', async () => {
    const { env } = fixture();
    const reference = mediaReference(publicAsset);
    const browser = await serveDev(request(reference), env);
    expect(browser.status).toBe(200);
    expect(browser.headers.get('content-type')).toBe('image/png');
    expect(browser.headers.get('cache-control')).toBe('public, max-age=60');
    expect(browser.headers.get('content-length')).toBe(String(pixels.byteLength));
    expect(browser.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await browser.arrayBuffer())).toEqual(pixels);

    const head = await serveDev(request(reference, { method: 'HEAD' }), env);
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(pixels.byteLength));
    expect(head.body).toBeNull();

    const ssr = await stateFor(env).localFetch(request(reference));
    expect(ssr.status).toBe(200);
    expect(new Uint8Array(await ssr.arrayBuffer())).toEqual(pixels);
  });

  it('opens private bytes from a real same-origin browser session without admitting SSR identity claims', async () => {
    const fixtureData = fixture();
    const project = new DevContentProject(openNodeSqlStorage(':memory:'), fixtureData.env);
    const env = { ...fixtureData.env, DEV_CONTENT_PROJECT: project };
    const reference = mediaReference(privateAsset);
    const forged = {
      [IDENTITY_HEADER]: JSON.stringify({ id: 'developer', may: [] }),
      [DRAFT_ACCESS_HEADER]: '1',
      'sec-fetch-site': 'same-origin',
    };
    try {
      const anonymous = await serveDev(request(reference, { headers: { ...forged, cookie: `${DEV_CONTENT_COOKIE}=fake` } }), env);
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers.get('cache-control')).toBe('private, no-store');
      expect((await stateFor(env).localFetch(request(reference, { headers: forged }))).status).toBe(401);
      expect(fixtureData.fetch).not.toHaveBeenCalled();

      const opened = await serveDev(request(`${DEV_CONTENT_BOOTSTRAP_PATH}?key=${env.DEV_CONTENT_BOOTSTRAP}`), env);
      expect(opened.status).toBe(303);
      const cookie = opened.headers.get('set-cookie')!.split(';')[0];
      const browser = await serveDev(request(reference, { headers: { cookie, 'sec-fetch-site': 'same-origin' } }), env);
      expect(browser.status).toBe(200);
      expect(browser.headers.get('cache-control')).toBe('private, no-store');
      expect(browser.headers.get('access-control-allow-origin')).toBeNull();
      expect(browser.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      expect(new Uint8Array(await browser.arrayBuffer())).toEqual(pixels);

      const crossSite = await serveDev(request(reference, { headers: { cookie, 'sec-fetch-site': 'cross-site' } }), env);
      expect(crossSite.status).toBe(401);
      const session = await project.context(cookie.slice(cookie.indexOf('=') + 1), false);
      expect(await project.revokeSession(session!)).toMatchObject({ status: 200 });
      const revoked = await serveDev(request(reference, { headers: { cookie, 'sec-fetch-site': 'same-origin' } }), env);
      expect(revoked.status).toBe(401);
      expect(fixtureData.fetch).toHaveBeenCalledTimes(1);
    } finally {
      await project.close();
    }
  });

  it('refuses another incarnation, foreign or expired principals, and writes before opening the file', async () => {
    const { env, fetch } = fixture();
    const otherIncarnation = mediaReference({ ...publicAsset, incarnation: '11d798ef-10a7-46bc-9ec0-01cb68a01498' });
    expect((await handleDevArchivedMedia(request(otherIncarnation), env, null))?.status).toBe(404);
    const attemptedWrite = await handleDevArchivedMedia(request(mediaReference(publicAsset), { method: 'DELETE' }), env, null);
    expect(attemptedWrite?.status).toBe(405);
    expect(attemptedWrite?.headers.get('allow')).toBe('GET, HEAD');
    const privateRequest = request(mediaReference(privateAsset));
    const principal = { root: '3'.repeat(64), session: '4'.repeat(64), expiresAtMs: Date.now() + 60_000 };
    expect((await handleDevArchivedMedia(privateRequest, env, principal))?.status).toBe(401);
    expect((await handleDevArchivedMedia(privateRequest, env, { ...principal, root: env.DEV_CONTENT_ROOT!, expiresAtMs: 1 }))?.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fails closed if a file is absent or has a different length', async () => {
    const reference = mediaReference(publicAsset);
    const { env } = fixture({ DEV_ARCHIVE_MEDIA: createMemoryFetcher({}) });
    expect((await handleDevArchivedMedia(request(reference), env, null))?.status).toBe(404);
    const short = createMemoryFetcher({ [publicAsset.resourceId]: pixels.slice(0, 4) });
    expect((await handleDevArchivedMedia(request(reference), { ...env, DEV_ARCHIVE_MEDIA: short }, null))?.status).toBe(503);
  });
});
