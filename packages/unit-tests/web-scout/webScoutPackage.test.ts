import { describe, expect, it } from 'vitest';
import {
  ScreenshotError,
  photograph,
  readablePage,
  scoutSite,
} from '../../web-scout/src/web-scout';
import type { IPagePhotographer, IScreenshotRequest } from '../../web-scout/src/web-scout';

// Minimal JPEG SOF0 header declaring 320x240 pixels
function makeJpeg(width: number, height: number): ArrayBuffer {
  const bytes = new Uint8Array(11);
  bytes[0] = 0xff; bytes[1] = 0xd8;
  bytes[2] = 0xff; bytes[3] = 0xc0;
  bytes[4] = 0x00; bytes[5] = 0x09;
  bytes[6] = 8;
  bytes[7] = (height >> 8) & 0xff; bytes[8] = height & 0xff;
  bytes[9] = (width >> 8) & 0xff; bytes[10] = width & 0xff;
  return bytes.buffer;
}

describe('@mosetta/web-scout standalone package (no Cloudflare)', () => {
  it('scouts a site and extracts readable markdown without Cloudflare or DOM', async () => {
    const html = `<!doctype html><html lang="en"><head>
      <title>Acme Studio</title>
      <meta name="description" content="Design studio">
      <meta name="generator" content="Astro 5">
      <style>body { font-family: "Inter", sans-serif; color: #123456; }</style>
    </head><body><article><h1>Hello</h1><p>Welcome to <a href="/about">Acme</a>.</p></article></body></html>`;
    const facts = await scoutSite('acme.example', (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/sitemap.xml')) return Promise.resolve(new Response(null, { status: 404 }));
      return Promise.resolve(new Response(html, { headers: { 'content-type': 'text/html', 'x-vercel-id': 'abc' } }));
    });
    expect(facts.title).toBe('Acme Studio');
    expect(facts.platform).toBe('Astro');
    expect(facts.host).toBe('Vercel');
    expect(facts.fonts).toEqual(['Inter']);
    expect(facts.colors).toContain('#123456');

    const page = readablePage(html, 'https://acme.example/');
    expect(page.title).toBe('Acme Studio');
    expect(page.text).toContain('# Hello');
    expect(page.text).toContain('[Acme](https://acme.example/about)');
  });

  it('photographs pages via the provider-neutral IPagePhotographer port (no Cloudflare binding)', async () => {
    const calls: IScreenshotRequest[] = [];
    const photographer: IPagePhotographer = {
      captureJpeg: (req) => {
        calls.push(req);
        return Promise.resolve(makeJpeg(1280, 800));
      },
    };
    const shots = await photograph(photographer, 'https://acme.example/', 'desktop');
    expect(shots).toHaveLength(2);
    expect(calls[0].viewport).toEqual({ width: 1280, height: 800, deviceScaleFactor: 1 });
    expect(calls[1].fullPage).toBe(true);

    const empty: IPagePhotographer = { captureJpeg: () => Promise.resolve(new ArrayBuffer(0)) };
    await expect(photograph(empty, 'https://acme.example/', 'mobile')).rejects.toBeInstanceOf(ScreenshotError);
  });
});
