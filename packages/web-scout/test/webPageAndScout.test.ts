import { AppError } from '@mosetta/core';
import { describe, expect, it } from 'vitest';
import {
  HtmlContentExtractor,
  HtmlText,
  ScoutError,
  SiteAnalyzer,
  WebScoutClient,
  absoluteUrl,
  colorsOf,
  decodeEntities,
  fontsOf,
  hostOf,
  outlineOf,
  platformOf,
  readablePage,
  scoutSite,
} from '../src/web-scout';

const urlOf = (input: RequestInfo | URL): string => (
  typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.toString()
      : input.url
);

describe('@mosetta/web-scout HtmlText and HtmlContentExtractor', () => {
  it('decodes named, decimal, and hex HTML entities and preserves invalid references', () => {
    expect(HtmlText.decodeEntities('Tom &amp; Jerry &mdash; &#65; &#x42; &nbsp;&copy;')).toBe('Tom & Jerry — A B  ©');
    expect(decodeEntities('&unknown; &#0; &#x999999;')).toBe('&unknown; &#0; &#x999999;');
  });

  it('resolves relative URLs, rejects non-HTTP schemes, and unwraps Next.js image proxy URLs', () => {
    expect(HtmlText.resolveAbsoluteUrl('/img/a.png', 'https://acme.example/blog/post')).toBe('https://acme.example/img/a.png');
    expect(HtmlText.resolveAbsoluteUrl('mailto:hi@acme.example', 'https://acme.example/')).toBeNull();
    expect(HtmlText.resolveAbsoluteUrl('javascript:void(0)', 'https://acme.example/')).toBeNull();
    expect(HtmlText.resolveAbsoluteUrl('http://[::1', 'https://acme.example/')).toBeNull();
    expect(absoluteUrl('/_next/image?url=%2Fhero.webp&w=1200&q=75', 'https://acme.example/')).toBe('https://acme.example/hero.webp');
    expect(absoluteUrl('/_next/image?url=https%3A%2F%2Fcdn.example%2Fpic.jpg', 'https://acme.example/')).toBe('https://cdn.example/pic.jpg');
  });

  it('extracts readable markdown, metadata, deduplicated images, lists, quotes, code, and tables', () => {
    const html = `<!doctype html><html lang="en-US"><head>
      <title>Fallback Title</title>
      <meta property="og:title" content="Article &mdash; Title">
      <meta name="description" content="Summary text">
      <meta property="og:image" content="/cover.jpg">
    </head><body>
      <header><nav><a href="/skip">Nav</a></nav></header>
      <article>
        <!-- hidden comment -->
        <script>alert("no")</script>
        <h1>Heading One</h1>
        <p>Intro with <strong>bold</strong>, <em>italic</em>, <code>inline()</code>, and <a href="/docs">Docs</a> plus <a href="#top">Jump</a>.</p>
        <blockquote><p>Quoted wisdom</p></blockquote>
        <ol><li>First</li><li>Second<ul><li>Nested</li></ul></li></ol>
        <pre>const x = 1;\nconst y = 2;</pre>
        <table><tr><th>Col</th><td>Val</td></tr></table>
        <img src="/_next/image?url=%2Fpic.png&w=640" alt="Hero pic">
        <img data-src="/pic.png" alt="Duplicate">
        <img data-src="/second.png" alt="Second">
      </article>
      <footer>Footer noise</footer>
    </body></html>`;

    const extractor = new HtmlContentExtractor();
    const page = extractor.extract(html, 'https://acme.example/post');
    expect(page.title).toBe('Article — Title');
    expect(page.description).toBe('Summary text');
    expect(page.image).toBe('https://acme.example/cover.jpg');
    expect(page.lang).toBe('en-US');
    expect(page.text).toContain('# Heading One');
    expect(page.text).toContain('**bold**');
    expect(page.text).toContain('*italic*');
    expect(page.text).toContain('`inline()`');
    expect(page.text).toContain('[Docs](https://acme.example/docs)');
    expect(page.text).not.toContain('Nav');
    expect(page.text).not.toContain('Footer noise');
    expect(page.text).not.toContain('alert');
    expect(page.text).toContain('> Quoted wisdom');
    expect(page.text).toContain('1. First');
    expect(page.text).toContain('2. Second');
    expect(page.text).toContain('  - Nested');
    expect(page.text).toContain('```\nconst x = 1;\nconst y = 2;\n```');
    expect(page.text).toContain('| Col | Val');
    expect(page.images).toEqual([
      { src: 'https://acme.example/pic.png', alt: 'Hero pic' },
      { src: 'https://acme.example/second.png', alt: 'Second' },
    ]);

    expect(readablePage('<main><p>Main body</p></main>', 'https://acme.example/').text).toBe('Main body');
  });

  it('truncates extracted markdown beyond 60,000 characters with a notice', () => {
    const huge = `<article><p>${'word '.repeat(15_000)}</p></article>`;
    const page = new HtmlContentExtractor().extract(huge, 'https://acme.example/long');
    expect(page.text).toContain('… (cut: the page goes on for');
  });
});

describe('@mosetta/web-scout SiteAnalyzer and WebScoutClient', () => {
  it('detects platforms, hosts, fonts, colors, and outlines accurately', () => {
    expect(SiteAnalyzer.detectPlatform('<link href="/wp-content/a.css">', null)).toBe('WordPress');
    expect(SiteAnalyzer.detectPlatform('<div data-wf-site="1"></div>', null)).toBe('Webflow');
    expect(SiteAnalyzer.detectPlatform('<script src="https://cdn.shopify.com/x.js"></script>', null)).toBe('Shopify');
    expect(SiteAnalyzer.detectPlatform('<div id="___gatsby"></div>', null)).toBe('Gatsby');
    expect(SiteAnalyzer.detectPlatform('<script src="/_nuxt/entry.js"></script>', null)).toBe('Nuxt');
    expect(SiteAnalyzer.detectPlatform('<script src="/_app/immutable/app.js"></script>', null)).toBe('SvelteKit');
    expect(SiteAnalyzer.detectPlatform('<script src="/assets/index-abc123.js"></script>', null)).toBe('Vite (React or Vue)');
    expect(platformOf('<p>plain</p>', 'Custom CMS')).toBe('Custom CMS');
    expect(platformOf('<p>plain</p>', null)).toBeNull();

    expect(SiteAnalyzer.detectHost(new Headers({ 'x-vercel-id': '1' }))).toBe('Vercel');
    expect(SiteAnalyzer.detectHost(new Headers({ 'x-nf-request-id': '1' }))).toBe('Netlify');
    expect(SiteAnalyzer.detectHost(new Headers({ server: 'GitHub.com' }))).toBe('GitHub Pages');
    expect(SiteAnalyzer.detectHost(new Headers({ 'x-amz-cf-id': '1' }))).toBe('AWS CloudFront');
    expect(SiteAnalyzer.detectHost(new Headers({ 'fly-request-id': '1' }))).toBe('Fly.io');
    expect(hostOf(new Headers({ server: 'cloudflare' }))).toBe('Cloudflare');
    expect(hostOf(new Headers({ server: 'caddy' }))).toBeNull();

    const html = '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400&family=IBM+Plex+Mono">';
    const css = ':root{--heading:"Fraunces"} body{font-family:var(--heading),serif} @font-face{font-family:"CustomFace"}';
    expect(fontsOf(css, html)[0]).toBe('Fraunces');
    expect(fontsOf(css, html)).toContain('Space Grotesk');

    expect(colorsOf('a{color:#fff;background:#0a0e14}b{color:#0A0E14;border:rgb(0,255,159)}c{color:#000}')).toEqual([
      '#0a0e14',
      '#00ff9f',
      '#ffffff',
      '#000000',
    ]);

    expect(outlineOf('<h1><span aria-label="Brand"><span>B</span></span></h1><h2>H e l l o  W o r l d</h2><h3>Details</h3>')).toEqual([
      'h1: Brand',
      'h2: Hello World',
      'h3: Details',
    ]);
  });

  it('scouts a site with sitemap, stylesheets, feeds, WordPress API, and GitHub links', async () => {
    const html = `<!doctype html><html lang="en"><head>
      <title>Acme Studio</title>
      <meta name="description" content="Design studio">
      <meta name="generator" content="Astro 5">
      <meta name="theme-color" content="#123456">
      <meta property="og:image" content="/og.png">
      <link rel="stylesheet" href="/app.css">
      <link rel="icon" href="/favicon.ico">
      <link rel="https://api.w.org/" href="/wp-json/">
      <link rel="alternate" type="application/atom+xml" href="/atom.xml">
      <style>body { font-family: "Inter", sans-serif; color: #123456; }</style>
    </head><body>
      <article>
        <h1>Hello</h1>
        <p>Welcome to <a href="/about">Acme</a> and <a href="https://github.com/acme/web.git">Repo</a> and <a href="https://github.com/pricing/plans">Pricing</a>.</p>
      </article>
    </body></html>`;

    const client = new WebScoutClient({
      fetchImpl: (input) => {
        const url = urlOf(input);
        if (url.endsWith('/sitemap.xml')) return Promise.resolve(new Response(null, { status: 404 }));
        if (url.endsWith('/app.css')) return Promise.resolve(new Response('@keyframes fade { from { opacity: 0; } }'));
        return Promise.resolve(new Response(html, { headers: { 'content-type': 'text/html', 'x-vercel-id': 'abc' } }));
      },
    });

    const facts = await client.scout('acme.example');
    expect(facts).toMatchObject({
      title: 'Acme Studio',
      description: 'Design studio',
      lang: 'en',
      platform: 'Astro',
      host: 'Vercel',
      pages: ['/about'],
      sitemapPages: null,
      fonts: ['Inter'],
      themeColor: '#123456',
      animations: 1,
      feeds: ['https://acme.example/atom.xml'],
      wordpressApi: 'https://acme.example/wp-json/',
      github: ['https://github.com/acme/web'],
      image: 'https://acme.example/og.png',
      icon: 'https://acme.example/favicon.ico',
    });
    expect(facts.colors).toContain('#123456');

    const legacyFacts = await scoutSite('acme.example', (input) => {
      const url = urlOf(input);
      if (url.endsWith('/sitemap.xml')) return Promise.resolve(new Response(null, { status: 404 }));
      return Promise.resolve(new Response(html, { headers: { 'x-vercel-id': 'abc' } }));
    });
    expect(legacyFacts.title).toBe('Acme Studio');
  });

  it('throws ScoutError with parentError when the target site is unreachable', async () => {
    const networkFailure = new Error('ECONNRESET');
    const client = new WebScoutClient({
      fetchImpl: () => Promise.reject(networkFailure),
    });

    try {
      await client.scout('down.example');
      expect.unreachable('expected ScoutError');
    } catch (caught) {
      expect(caught).toBeInstanceOf(ScoutError);
      expect(AppError.isAppError<ScoutError>(caught, 'SCOUT_FETCH_FAILED')).toBe(true);
      expect((caught as ScoutError).parentError).toBe(networkFailure);
      expect((caught as ScoutError).message).toBe('down.example did not answer');
    }

    const http500Client = new WebScoutClient({
      fetchImpl: () => Promise.resolve(new Response('fail', { status: 500 })),
    });
    await expect(http500Client.scout('broken.example')).rejects.toBeInstanceOf(ScoutError);
  });
});
