// What crawlers and share cards read: canonical, alternates and the share card against the
// project's PUBLIC origin (a client's proxy serves our pages under their domain), a preview never
// indexed, a hidden page kept out; the sitemap lists concrete server-rendered pages in every
// language; robots points at it.
import { describe, expect, it } from 'vitest';
import { isIndexable, pathInLanguage, PUBLIC_ORIGIN_HEADER, publicOriginOf, robotsTxt, seoHeadTags, SITE_ICON_HEADER, siteIconOf, sitemapXml } from '../../server/src/seo';
import type { IHeadTag } from '../../server/src/seo';

const one = { languages: ['en'], defaultLanguage: 'en' };
const three = { languages: ['en', 'ru', 'de'], defaultLanguage: 'en' };
const byKey = (tags: IHeadTag[]) => Object.fromEntries(tags.map((t) => [t.key, t.attributes]));

describe('the public origin', () => {
  it('is what the trust boundary declared, else the request\'s own', () => {
    expect(publicOriginOf(new Request('https://acme.mosetta.app/blog', { headers: { [PUBLIC_ORIGIN_HEADER]: 'https://www.acme.com/' } }))).toBe('https://www.acme.com');
    expect(publicOriginOf(new Request('https://acme.mosetta.app/blog'))).toBe('https://acme.mosetta.app');
    expect(publicOriginOf(new Request('https://acme.mosetta.app/', { headers: { [PUBLIC_ORIGIN_HEADER]: 'javascript:alert(1)' } })), 'not an origin').toBe('https://acme.mosetta.app');
  });

  it('a language other than the default leads the path', () => {
    expect(pathInLanguage('/blog/x', 'en', three)).toBe('/blog/x');
    expect(pathInLanguage('/blog/x', 'ru', three)).toBe('/ru/blog/x');
    expect(pathInLanguage('/', 'de', three)).toBe('/de');
  });
});

describe('the head', () => {
  it('names the page under the public origin, in its language, with every sibling language', () => {
    const tags = byKey(seoHeadTags({ publicOrigin: 'https://www.acme.com', pathname: '/blog/x', lang: 'ru', languages: three, meta: { title: 'T', description: 'D', image: 'https://cdn/x.png', date: '2026-09-01' }, preview: false }));
    expect(tags['seo:canonical']).toEqual({ rel: 'canonical', href: 'https://www.acme.com/ru/blog/x' });
    expect(tags['seo:alternate:en'].href).toBe('https://www.acme.com/blog/x');
    expect(tags['seo:alternate:de'].href).toBe('https://www.acme.com/de/blog/x');
    expect(tags['seo:alternate:x-default'].href).toBe('https://www.acme.com/blog/x');
    expect(tags['seo:og:url'].content).toBe('https://www.acme.com/ru/blog/x');
    expect(tags['seo:og:type'].content).toBe('article');
    expect(tags['seo:og:image'].content).toBe('https://cdn/x.png');
    expect(tags['seo:twitter:card'].content).toBe('summary_large_image');
    expect(tags['seo:robots'], 'indexable').toBeUndefined();
  });

  it('one language: no alternates; nothing said that the page does not say', () => {
    const tags = byKey(seoHeadTags({ publicOrigin: 'https://a.mosetta.app', pathname: '/', lang: 'en', languages: one, meta: undefined, preview: false }));
    expect(Object.keys(tags).some((k) => k.startsWith('seo:alternate'))).toBe(false);
    expect(tags['seo:og:title']).toBeUndefined();
    expect(tags['seo:og:type'].content).toBe('website');
    expect(tags['seo:twitter:card'].content).toBe('summary');
  });

  it('a hidden page says noindex; a preview says only that', () => {
    expect(byKey(seoHeadTags({ publicOrigin: 'https://a', pathname: '/', lang: 'en', languages: one, meta: { noindex: true }, preview: false }))['seo:robots'].content).toBe('noindex');
    const preview = seoHeadTags({ publicOrigin: 'https://a', pathname: '/', lang: 'en', languages: three, meta: { title: 'T' }, preview: true });
    expect(preview.map((t) => t.key)).toEqual(['seo:robots']);
  });

  it('the icon: the page\'s own, else the site\'s the Worker handed over — a preview too; nothing that is no picture\'s address', () => {
    const head = (meta: { icon?: string } | undefined, icon: string | null, preview = false) => byKey(seoHeadTags({ publicOrigin: 'https://a', pathname: '/', lang: 'en', languages: one, meta, preview, icon }))['seo:icon'];
    expect(head(undefined, 'https://cdn.example/icons/site.svg')).toEqual({ rel: 'icon', href: 'https://cdn.example/icons/site.svg' });
    expect(head({ icon: 'https://cdn.example/page.png' }, 'https://cdn.example/icons/site.svg'), 'the page\'s own first').toEqual({ rel: 'icon', href: 'https://cdn.example/page.png' });
    expect(head({ icon: 'javascript:alert(1)' }, 'data:image/svg+xml,%3Csvg%3E%3C%2Fsvg%3E'), 'no address: the site\'s').toEqual({ rel: 'icon', href: 'data:image/svg+xml,%3Csvg%3E%3C%2Fsvg%3E' });
    expect(head(undefined, null)).toBeUndefined();
    expect(head(undefined, 'https://cdn.example/icons/site.svg', true), 'a preview wears it too').toEqual({ rel: 'icon', href: 'https://cdn.example/icons/site.svg' });
    const asked = (value: string) => siteIconOf(new Request('https://a/', { headers: { [SITE_ICON_HEADER]: value } }));
    expect(asked('https://cdn.example/i.svg')).toBe('https://cdn.example/i.svg');
    expect(asked('http://cdn.example/i.svg')).toBeNull();
    expect(asked('https://x/"><script>')).toBeNull();
    expect(asked('/favicon.ico?i=0123456789ab'), 'the site\'s own icon, at the site\'s own address').toBe('/favicon.ico?i=0123456789ab');
    expect(asked('/favicon.ico?i=x')).toBeNull();
    expect(asked('/elsewhere.png')).toBeNull();
  });
});

describe('the sitemap and robots', () => {
  it('lists every page in every language, each with its siblings', () => {
    const xml = sitemapXml('https://www.acme.com', [{ pattern: '/', date: '2026-09-01' }, { pattern: '/blog/a&b' }], { languages: ['en', 'ru'], defaultLanguage: 'en' });
    expect(xml).toContain('<loc>https://www.acme.com/</loc>');
    expect(xml).toContain('<loc>https://www.acme.com/ru</loc>');
    expect(xml).toContain('<loc>https://www.acme.com/ru/blog/a&amp;b</loc>');
    expect(xml).toContain('<lastmod>2026-09-01</lastmod>');
    expect(xml).toContain('<xhtml:link rel="alternate" hreflang="ru" href="https://www.acme.com/ru/blog/a&amp;b"/>');
    expect((xml.match(/<url>/g) ?? []).length).toBe(4);
    expect(sitemapXml('https://a', [{ pattern: '/' }], one)).not.toContain('xhtml');
  });

  it('only concrete, server-rendered, visible pages; never a layout', () => {
    expect(isIndexable('/blog/x', { ssr: true })).toBe(true);
    expect(isIndexable('/workbench', {}), 'not rendered on the server: an app shell').toBe(false);
    expect(isIndexable('/blog/{slug}', { ssr: true })).toBe(false);
    expect(isIndexable('/_layouts/blog', { ssr: true })).toBe(false);
    expect(isIndexable('/draft', { ssr: true, meta: { noindex: true } })).toBe(false);
    expect(isIndexable('/x', null)).toBe(false);
  });

  it('robots allows everything and names the sitemap', () => {
    expect(robotsTxt('https://www.acme.com')).toBe('User-agent: *\nAllow: /\n\nSitemap: https://www.acme.com/sitemap.xml\n');
  });
});
