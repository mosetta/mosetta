import { describe, expect, it, vi } from 'vitest';
import { planDeletedMedia } from '../src/gc/gcMedia';
import { handleMediaDescribe, MEDIA_DESCRIBE_PATH } from '../src/host/mediaDescribeHttp';
import { injectSsrMediaDimensions, withSsrMediaDimensions } from '../src/host/ssrMediaDimensions';

const SAMPLE_DATA_URL = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';

describe('PM-0087 host-platform Media 2.0 endpoints & 0 CLS SSR', () => {
  it('returns graceful unavailable when AI is not configured and blocks callers without content.edit', async () => {
    const forbidden = await handleMediaDescribe(
      new Request(`https://site.invalid${MEDIA_DESCRIBE_PATH}`, { method: 'GET' }),
      { canEdit: false, secrets: null, projectId: 'p1' },
    );
    expect(forbidden.status).toBe(403);

    const status = await handleMediaDescribe(
      new Request(`https://site.invalid${MEDIA_DESCRIBE_PATH}`, { method: 'GET' }),
      { canEdit: true, secrets: null, projectId: 'p1' },
    );
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ available: false });

    const post = await handleMediaDescribe(
      new Request(`https://site.invalid${MEDIA_DESCRIBE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ imageDataUrl: SAMPLE_DATA_URL, filename: 'hero.png' }),
      }),
      { canEdit: true, secrets: null, projectId: 'p1' },
    );
    expect(post.status).toBe(200);
    expect(await post.json()).toEqual({ available: false, status: 'unavailable' });
  });

  it('proxies AI vision description via project secrets and degrades gracefully on upstream error', async () => {
    const fakeSecrets = {
      resolve: vi.fn((_projectId: string, _ns: string, _mod: string, name: string) => Promise.resolve(name === 'OPENAI_API_KEY' ? 'sk-test' : null)),
    };
    const okFetch = vi.fn(() => Promise.resolve(Response.json({
      choices: [{ message: { content: '```json\n{"title":"Ocean Sunset","description":"Golden sunset over calm ocean waves."}\n```' } }],
    })));

    const check = await handleMediaDescribe(
      new Request(`https://site.invalid${MEDIA_DESCRIBE_PATH}`, { method: 'GET' }),
      { canEdit: true, secrets: fakeSecrets as never, projectId: 'p1', fetchImpl: okFetch },
    );
    expect(await check.json()).toEqual({ available: true });

    const described = await handleMediaDescribe(
      new Request(`https://site.invalid${MEDIA_DESCRIBE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ imageDataUrl: SAMPLE_DATA_URL, filename: 'sunset.jpg' }),
      }),
      { canEdit: true, secrets: fakeSecrets as never, projectId: 'p1', fetchImpl: okFetch },
    );
    expect(described.status).toBe(200);
    expect(await described.json()).toEqual({
      available: true,
      title: 'Ocean Sunset',
      description: 'Golden sunset over calm ocean waves.',
    });

    const failingFetch = vi.fn(() => Promise.resolve(new Response('upstream error', { status: 502 })));
    const degraded = await handleMediaDescribe(
      new Request(`https://site.invalid${MEDIA_DESCRIBE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ imageDataUrl: SAMPLE_DATA_URL }),
      }),
      { canEdit: true, secrets: fakeSecrets as never, projectId: 'p1', fetchImpl: failingFetch },
    );
    expect(degraded.status).toBe(200);
    expect(await degraded.json()).toMatchObject({ available: true, status: 'error' });
  });

  it('injects width, height, and zero-specificity aspect-ratio into SSR HTML for 0 CLS', async () => {
    const id1 = '11111111-1111-1111-1111-111111111111';
    const inc1 = '22222222-2222-2222-2222-222222222222';
    const id2 = '33333333-3333-3333-3333-333333333333';
    const html = `<!doctype html><html><head><title>Docs</title></head><body>
      <img class="ui-image" src="/__mosetta__/media/resource/${id1}/${inc1}" alt="Hero" />
      <img src="https://cdn.mosetta.dev/p/media/${id2}/2026/12/a-diagram.png" alt="Diagram">
      <img width="100" height="50" src="/__mosetta__/media/resource/${id1}/${inc1}" alt="Sized">
    </body></html>`;

    const resolver = vi.fn(() => Promise.resolve(new Map([
      [id1, { resourceId: id1, width: 1600, height: 900, aspectRatio: 1600 / 900 }],
      [id2, { resourceId: id2, width: 1200, height: 800, aspectRatio: 1.5 }],
    ])));

    const enriched = await injectSsrMediaDimensions(html, resolver);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(enriched).toContain(`width="1600" height="900" data-mosetta-media="${id1}"`);
    expect(enriched).toContain(`width="1200" height="800" data-mosetta-media="${id2}"`);
    expect(enriched).toContain(`<style data-mosetta-media-cls>:where(img[data-mosetta-media]){height:auto}:where(img[data-mosetta-media="${id1}"]){aspect-ratio:1600/900}:where(img[data-mosetta-media="${id2}"]){aspect-ratio:1200/800}</style></head>`);
    // Already-sized img stays untouched
    expect(enriched).toContain(`<img width="100" height="50" src="/__mosetta__/media/resource/${id1}/${inc1}" alt="Sized">`);

    // No <img> -> 0 SQL lookups
    const noImgResolver = vi.fn(() => Promise.resolve(new Map()));
    const plain = await injectSsrMediaDimensions('<html><body><p>Hello</p></body></html>', noImgResolver);
    expect(plain).toBe('<html><body><p>Hello</p></body></html>');
    expect(noImgResolver).not.toHaveBeenCalled();

    // Response wrapper skips non-HTML and editing surfaces
    const res = await withSsrMediaDimensions(
      new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
      resolver,
      false,
    );
    expect(await res.text()).toContain('data-mosetta-media-cls');
  });

  it('includes thumbKey in GC deleted media plan', () => {
    const deletes: Array<{ store: string; key: string; size: number; category: string }> = [];
    planDeletedMedia({
      projectId: 'p1',
      nowMs: 100 * 60 * 60 * 1000,
      graceWindowMs: 24 * 60 * 60 * 1000,
      deletedMedia: [{
        projectId: 'p1',
        resourceId: 'r1',
        deletedAt: 1000,
        size: 4096,
        savedKey: 'saved/p1/r1/inc/sha',
        publicKey: 'media/r1/2026/12/a.png',
        thumbKey: 'thumbs/r1/inc.webp',
      }],
    } as never, deletes as never);
    expect(deletes).toEqual(expect.arrayContaining([
      expect.objectContaining({ store: 'content', key: '__mosetta_media__/saved/p1/r1/inc/sha' }),
      expect.objectContaining({ store: 'content', key: '__mosetta_media__/thumbs/r1/inc.webp' }),
      expect.objectContaining({ store: 'media', key: 'media/r1/2026/12/a.png' }),
    ]));
  });
});
