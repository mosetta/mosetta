import {
  MEDIA_COMPLETE_PATH,
  MEDIA_PUBLISH_PATH,
  MEDIA_SHARE_PATH,
  MEDIA_UPLOAD_PATH,
} from '@mosetta/content/media';
import type { IMediaResourcePort } from '@mosetta/content/media';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '@mosetta/host-platform/bridges';
import { signViewGrant } from '@mosetta/host-platform/tokens';
import { IdentityError } from '@mosetta/identity';
import { describe, expect, it, vi } from 'vitest';
import {
  HOST_MEDIA_AVAILABILITY_PATH,
  HostMediaBridge,
  MEDIA_BRIDGE_PATH,
  hostMediaPath,
} from '../src/host';
import type { IMediaAuthorityBinding } from '../src/host';
import {
  MediaAuthError,
  MediaAuthorityServer,
  MediaConfigError,
  MediaHttpCodec,
  MediaRequestError,
  RootMediaController,
} from '../src/media';
import type { IPortableMediaRuntime } from '../src/media';

function createStubPort(): IMediaResourcePort & {
  issue: ReturnType<typeof vi.fn>;
  complete: ReturnType<typeof vi.fn>;
  publish: ReturnType<typeof vi.fn>;
  read: ReturnType<typeof vi.fn>;
  share: ReturnType<typeof vi.fn>;
} {
  return {
    issue: vi.fn(() => Promise.resolve({ ticket: 'a'.repeat(64), expiresAtMs: Date.now() + 60_000, upload: { method: 'PUT' as const, url: 'https://upload.invalid/x', headers: {} } })),
    complete: vi.fn(() => Promise.resolve({ resourceId: 'r1', incarnation: 'i1', reference: '/__mosetta__/media/resource/r1/i1', type: 'image/png', size: 8 })),
    publish: vi.fn(() => Promise.resolve({ url: 'https://cdn.invalid/x.png' })),
    read: vi.fn(() => Promise.resolve(new Response('bytes', { status: 200 }))),
    share: vi.fn(() => Promise.resolve({ grant: 'signed-grant' })),
  };
}

describe('MediaHttpCodec & RootMediaController', () => {
  it('decodes bounded JSON objects and rejects missing, oversized, invalid, or non-object bodies', async () => {
    const valid = new Request('https://site.invalid/x', {
      method: 'POST',
      body: JSON.stringify({ ticket: 'abc' }),
    });
    expect(await MediaHttpCodec.readJson(valid)).toEqual({ ticket: 'abc' });

    await expect(MediaHttpCodec.readJson(new Request('https://site.invalid/x', { method: 'POST' }))).rejects.toBeInstanceOf(MediaRequestError);
    await expect(MediaHttpCodec.readJson(new Request('https://site.invalid/x', { method: 'POST', body: 'x'.repeat(5000) }))).rejects.toBeInstanceOf(MediaRequestError);
    await expect(MediaHttpCodec.readJson(new Request('https://site.invalid/x', { method: 'POST', body: '{bad json' }))).rejects.toBeInstanceOf(MediaRequestError);
    await expect(MediaHttpCodec.readJson(new Request('https://site.invalid/x', { method: 'POST', body: '[1,2,3]' }))).rejects.toBeInstanceOf(MediaRequestError);
  });

  it('parses bearer headers and translates errors into safe no-store JSON responses', async () => {
    expect(MediaHttpCodec.parseBearerToken(new Request('https://site.invalid/x'))).toBeNull();
    expect(MediaHttpCodec.parseBearerToken(new Request('https://site.invalid/x', { headers: { authorization: 'Bearer tok.123' } }))).toBe('tok.123');
    expect(() => MediaHttpCodec.parseBearerToken(new Request('https://site.invalid/x', { headers: { authorization: 'Basic abc' } }))).toThrow(MediaAuthError);

    const mediaRes = MediaHttpCodec.toErrorResponse(new MediaRequestError('Bad input', { publicMessage: 'Bad input' }));
    expect(mediaRes.status).toBe(400);
    expect(mediaRes.headers.get('cache-control')).toBe('no-store');
    expect(await mediaRes.json()).toEqual({ error: { code: 'INVALID_REQUEST', message: 'Bad input' } });

    const rawRes = MediaHttpCodec.toErrorResponse(new Error('secret stack'));
    expect(rawRes.status).toBe(503);
    expect(await rawRes.json()).toEqual({ error: { code: 'IDENTITY_UNAVAILABLE', message: 'The identity service is unavailable' } });
  });

  it('dispatches read, upload, complete, publish, and share routes and enforces methods/paths', async () => {
    expect(() => new RootMediaController('', () => Promise.resolve(createStubPort()))).toThrow(MediaConfigError);

    const port = createStubPort();
    const resources = vi.fn((_pass: string | null) => Promise.resolve(port));
    const controller = new RootMediaController('proj-1', resources);
    const refPath = '/__mosetta__/media/resource/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222';

    const wrongReadMethod = await controller.fetch(new Request(`https://site.invalid${refPath}`, { method: 'POST' }));
    expect(wrongReadMethod.status).toBe(405);
    expect(wrongReadMethod.headers.get('allow')).toBe('GET, HEAD');

    const wrongMutationMethod = await controller.fetch(new Request(`https://site.invalid${MEDIA_UPLOAD_PATH}`, { method: 'GET' }));
    expect(wrongMutationMethod.status).toBe(405);
    expect(wrongMutationMethod.headers.get('allow')).toBe('POST');

    const unknownPost = await controller.fetch(new Request('https://site.invalid/__mosetta__/media/unknown', { method: 'POST' }));
    expect(unknownPost.status).toBe(404);

    const readRes = await controller.fetch(new Request(`https://site.invalid${refPath}?mediaGrant=g1`, {
      method: 'HEAD',
      headers: { range: 'bytes=0-3', authorization: 'Bearer pass-1' },
    }));
    expect(readRes.status).toBe(200);
    expect(resources).toHaveBeenLastCalledWith('pass-1');
    expect(port.read).toHaveBeenCalledWith({
      resourceId: '11111111-1111-4111-8111-111111111111',
      incarnation: '22222222-2222-4222-8222-222222222222',
      head: true,
      range: 'bytes=0-3',
      grant: 'g1',
    });

    for (const [path, method] of [
      [MEDIA_UPLOAD_PATH, 'issue'],
      [MEDIA_COMPLETE_PATH, 'complete'],
      [MEDIA_PUBLISH_PATH, 'publish'],
      [MEDIA_SHARE_PATH, 'share'],
    ] as const) {
      const res = await controller.fetch(new Request(`https://site.invalid${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer pass-2' },
        body: JSON.stringify({ sample: true }),
      }));
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(port[method]).toHaveBeenCalledWith({ sample: true });
    }

    const badAuth = await controller.fetch(new Request(`https://site.invalid${MEDIA_UPLOAD_PATH}`, {
      method: 'POST',
      headers: { authorization: 'Invalid' },
      body: JSON.stringify({}),
    }));
    expect(badAuth.status).toBe(401);
  });
});

describe('MediaAuthorityServer & HostMediaBridge', () => {
  it('handles bridge routing, project validation, availability probe guards, and source binding', async () => {
    const runtime = {} as IPortableMediaRuntime;

    const outside = await MediaAuthorityServer.serve(new Request('https://internal.invalid/other'), runtime);
    expect(outside.status).toBe(404);

    const missingProject = await MediaAuthorityServer.serve(new Request(`https://internal.invalid${MEDIA_BRIDGE_PATH}`), runtime);
    expect(missingProject.status).toBe(400);

    const mismatchedProject = await MediaAuthorityServer.serve(
      new Request(`https://internal.invalid${MEDIA_BRIDGE_PATH}proj-a${HOST_MEDIA_AVAILABILITY_PATH}`),
      runtime,
      { projectId: 'proj-b' },
    );
    expect(mismatchedProject.status).toBe(400);

    const badAvailMethod = await MediaAuthorityServer.serve(
      new Request(`https://internal.invalid${MEDIA_BRIDGE_PATH}proj-a${HOST_MEDIA_AVAILABILITY_PATH}`, { method: 'POST' }),
      runtime,
    );
    expect(badAvailMethod.status).toBe(400);

    const badAvailQuery = await MediaAuthorityServer.serve(
      new Request(`https://internal.invalid${MEDIA_BRIDGE_PATH}proj-a${HOST_MEDIA_AVAILABILITY_PATH}?x=1`),
      runtime,
    );
    expect(badAvailQuery.status).toBe(400);

    const badAvailHeader = await MediaAuthorityServer.serve(
      new Request(`https://internal.invalid${MEDIA_BRIDGE_PATH}proj-a${HOST_MEDIA_AVAILABILITY_PATH}`, { headers: { cookie: 'a=1' } }),
      runtime,
    );
    expect(badAvailHeader.status).toBe(400);

    const admission = {
      slot: 'content' as const,
      seal: { deploymentId: 'dep-1', pinId: 'pin-1', moduleId: 'mod-1', path: 'p.js', integrity: 'sha256-x', sourceUrl: 'https://code.invalid/p.js' },
    } as unknown as IRootSourceAdmission;
    const policy: IRootSourcePolicyPort = { check: vi.fn(() => Promise.resolve()) };

    expect(await MediaAuthorityServer.bind(policy, 'proj-a', admission)).toEqual({ projectId: 'proj-a', source: admission });
    expect(policy.check).toHaveBeenCalledWith(admission);

    await expect(MediaAuthorityServer.bind(policy, 'bad/id', admission)).rejects.toBeInstanceOf(IdentityError);
    await expect(MediaAuthorityServer.bind(null, 'proj-a', admission)).rejects.toMatchObject({ code: 'IDENTITY_UNAVAILABLE' });
    await expect(MediaAuthorityServer.bind(policy, 'proj-a', { ...admission, slot: 'other' as 'content' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('bridges public reads, preview cookies, identity forwarding, source binding, and availability checks', async () => {
    expect(hostMediaPath(MEDIA_UPLOAD_PATH)).toBe(true);
    expect(hostMediaPath('/__mosetta__/not-media')).toBe(false);
    expect(() => new HostMediaBridge({ projectId: '', origin: 'https://site.invalid', identity: null, binding: { fetch: vi.fn() }, previewSecret: null })).toThrow(IdentityError);

    const refPath = '/__mosetta__/media/resource/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222';
    const secret = 'host-preview-secret';
    const cookie = await signViewGrant(
      { sub: 'u1', via: 'test', login: 'Tester' },
      'site.invalid',
      { previewToken: 'home.d-000001', override: null, resource: { target: { resourceId: 'p1', incarnation: 'i1', accessVersion: 1 }, proof: 'p' } },
      secret,
      new Date(),
      60,
      'grant-token-1',
      'proj-1',
    );

    const bindingFetch = vi.fn((req: Request) => {
      const url = new URL(req.url);
      if (url.searchParams.get('mediaGrant') === 'grant-token-1') {
        return Promise.resolve(new Response('granted-bytes', { status: 200 }));
      }
      if (url.pathname.endsWith(MEDIA_UPLOAD_PATH)) {
        return Promise.resolve(Response.json({ ok: true, hadAuth: req.headers.has('authorization'), hadCookie: req.headers.has('cookie') }));
      }
      return Promise.resolve(new Response(null, { status: 401 }));
    });

    const unauthed = new HostMediaBridge({
      projectId: 'proj-1',
      origin: 'https://site.invalid',
      identity: null,
      binding: { fetch: bindingFetch },
      previewSecret: secret,
    }).handler();
    await expect(unauthed(new Request('https://site.invalid/not-media'))).rejects.toBeInstanceOf(IdentityError);

    const viaCookie = await unauthed(new Request(`https://site.invalid${refPath}`, {
      headers: { cookie: `mosetta-preview.home.d-000001=${cookie}`, range: 'bytes=0-4' },
    }));
    expect(viaCookie.status).toBe(200);
    expect(await viaCookie.text()).toBe('granted-bytes');

    const denied = await unauthed(new Request(`https://site.invalid${refPath}`));
    expect(denied.status).toBe(401);

    const strippedPost = await unauthed(new Request(`https://site.invalid${MEDIA_UPLOAD_PATH}`, {
      method: 'POST',
      headers: { authorization: 'Bearer forged', cookie: 'sess=1' },
      body: '{}',
    }));
    expect(await strippedPost.json()).toEqual({ ok: true, hadAuth: false, hadCookie: false });

    const forward = vi.fn((req: Request, send: (r: Request) => Promise<Response>) => send(new Request(req, { headers: { authorization: 'Bearer forwarded' } })));
    const boundPort = { fetch: vi.fn((req: Request) => Promise.resolve(Response.json({ auth: req.headers.get('authorization') }))) };
    const bindMedia = vi.fn(() => Promise.resolve(boundPort));
    const admission = { slot: 'content', seal: {} } as unknown as IRootSourceAdmission;
    const withSource = new HostMediaBridge({
      projectId: 'proj-1',
      origin: 'https://site.invalid',
      identity: { forward },
      binding: { fetch: vi.fn(), bindMedia } as unknown as IMediaAuthorityBinding,
      previewSecret: null,
      source: admission,
    }).handler();

    const forwardedRes = await withSource(new Request(`https://site.invalid${MEDIA_UPLOAD_PATH}`, { method: 'POST', body: '{}' }));
    expect(bindMedia).toHaveBeenCalledWith('proj-1', admission);
    expect(await forwardedRes.json()).toEqual({ auth: 'Bearer forwarded' });

    expect(await HostMediaBridge.available('proj-1', 'https://site.invalid', { fetch: () => Promise.resolve(new Response(null, { status: 204 })) })).toBe(true);
    expect(await HostMediaBridge.available('proj-1', 'https://site.invalid', { fetch: () => Promise.resolve(new Response(null, { status: 503 })) })).toBe(false);
    expect(await HostMediaBridge.available('proj-1', 'https://site.invalid', { fetch: () => Promise.reject(new Error('offline')) })).toBe(false);
  });
});
