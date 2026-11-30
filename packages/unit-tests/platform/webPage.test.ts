// A web page as an assistant reads it to carry an article over: the article (or the main part) as
// a little markdown, what no reader reads left out, pictures and links with their real addresses,
// what the head says about the page.
import { describe, expect, it } from 'vitest';
import { HtmlContentExtractor, HtmlText } from '../../web-scout/src/web-scout';

const PAGE = `<!doctype html><html lang="en"><head>
<title>Fallback title</title>
<meta property="og:title" content="Tired of AI &amp; headlines">
<meta name="description" content="Why the future scares us">
<meta property="og:image" content="/cover.png">
<script>window.junk = "<p>not text</p>"</script>
</head><body>
<header><nav><a href="/">Home</a><a href="/blog">Blog</a></nav></header>
<main>
  <h1>I&#x27;m so tired</h1>
  <p>First line with <strong>bold</strong> and <em>soft</em> words and a <a href="/blog/other">link</a>.</p>
  <img src="/_next/image?url=https%3A%2F%2Fcdn.example%2Fa.png&amp;w=1080&amp;q=75" alt="A picture">
  <ul><li><p>one</p></li><li>two<ul><li>two-a</li></ul></li></ul>
  <ol><li>first</li><li>second</li></ol>
  <blockquote><p>Men do not understand emotions.</p></blockquote>
  <table><tr><th>Tense</th><th>Use</th></tr><tr><td>Past</td><td>finished time</td></tr></table>
  <pre><code>line 1
line 2</code></pre>
  <form><button>Subscribe</button><p>form text</p></form>
  <aside>related posts</aside>
</main>
<footer>© 2026</footer>
</body></html>`;

describe('a web page, read', () => {
  it('the main part as markdown; menus, scripts, forms and footers left out', () => {
    const page = new HtmlContentExtractor().extract(PAGE, 'https://site.example/blog/tired');
    expect(page).toMatchObject({ title: 'Tired of AI & headlines', description: 'Why the future scares us', image: 'https://site.example/cover.png', lang: 'en' });
    expect(page.text).toBe([
      '# I\'m so tired',
      'First line with **bold** and *soft* words and a [link](https://site.example/blog/other).',
      '![A picture](https://cdn.example/a.png)',
      '- one',
      '- two',
      '  - two-a',
      '1. first',
      '2. second',
      '> Men do not understand emotions.',
      '| Tense | Use',
      '| Past | finished time',
      '```\nline 1\nline 2\n```',
    ].join('\n\n'));
    expect(page.images).toEqual([{ src: 'https://cdn.example/a.png', alt: 'A picture' }]);
    for (const gone of ['Home', 'Subscribe', 'form text', 'related posts', '© 2026', 'not text']) expect(page.text).not.toContain(gone);
  });

  it('an article is read in place of the whole main part', () => {
    const page = new HtmlContentExtractor().extract('<main><p>menu-ish</p><article><h2>The post</h2><p>Body</p></article></main>', 'https://x.example/');
    expect(page.text).toBe('## The post\n\nBody');
  });

  it('entities and addresses', () => {
    expect(HtmlText.decodeEntities('&lt;b&gt; &amp; &#8212; &#x27;q&#x27; &nbsp;&unknown;')).toBe('<b> & — \'q\'  &unknown;');
    expect(HtmlText.resolveAbsoluteUrl('javascript:alert(1)', 'https://x.example/')).toBeNull();
    expect(HtmlText.resolveAbsoluteUrl('//cdn.example/i.png', 'https://x.example/a/b')).toBe('https://cdn.example/i.png');
  });
});
