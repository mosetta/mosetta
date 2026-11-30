// Scouting a site that is about to move in: what its markup and style sheets tell, read as text.
import { describe, expect, it } from 'vitest';
import { JpegInspector, SiteAddressValidator, SiteAnalyzer, WebScoutClient } from '../../web-scout/src/web-scout';
import { jsonOf, nextQuestion, questionOf } from '../../host-platform/src/ai';

const PAGE = `<!doctype html><html lang="en"><head><title>Andy — Fullstack Web Developer</title>
<meta name="description" content="Fullstack JavaScript developer.">
<link rel="stylesheet" href="/_next/static/css/app.css">
<link rel="icon" href="/icon.svg">
<link rel="alternate" type="application/rss+xml" href="/feed.xml">
<script src="/_next/static/chunks/main.js"></script>
<style>body{font-family:var(--font-mono),monospace}:root{--font-mono:"JetBrains Mono","Fira Code"}</style></head>
<body><h1><span aria-label="Andy"><span>A</span><span>n</span><span>d</span><span>y</span></span></h1>
<h2>Fullstack Web Developer</h2><canvas></canvas><video></video>
<a href="/about">About</a><a href="https://github.com/features/actions">Actions</a><a href="https://github.com/andy/portfolio">Code</a>
<a href="https://www.example.com/blog/first">First post</a></body></html>`;
const CSS = '.a{color:#0a0e14;background:#00ff9f}.b{color:#0A0E14}@keyframes blink{50%{opacity:0}}@keyframes rain{}.c{font-family:"Playfair Display",serif}';

describe('scouting a site', () => {
  it('reads what it is built with, from its markup and its answer', () => {
    expect(SiteAnalyzer.detectPlatform(PAGE, null)).toBe('Next.js');
    expect(SiteAnalyzer.detectPlatform('<script src="https://static.tildacdn.com/js/x.js">', null)).toBe('Tilda');
    expect(SiteAnalyzer.detectPlatform('<link href="/wp-content/themes/x.css">', 'WordPress 6.6')).toBe('WordPress');
    expect(SiteAnalyzer.detectPlatform('<p>plain</p>', 'Hand made')).toBe('Hand made');
    expect(SiteAnalyzer.detectHost(new Headers({ 'x-vercel-id': 'fra1::x' }))).toBe('Vercel');
    expect(SiteAnalyzer.detectHost(new Headers({ server: 'nginx' }))).toBeNull();
  });

  it('its faces (the body\'s first, through custom properties), colours and outline', () => {
    expect(SiteAnalyzer.extractFonts(CSS + PAGE.match(/<style>(.*)<\/style>/)![1], PAGE)[0]).toBe('JetBrains Mono');
    expect(SiteAnalyzer.extractColors('a{color:#fff;background:#0a0e14}b{color:#0A0E14;border-color:rgb(0, 255, 159)}c{color:#000}')).toEqual(['#0a0e14', '#00ff9f', '#ffffff', '#000000']);
    expect(SiteAnalyzer.extractOutline(PAGE)).toEqual(['h1: Andy', 'h2: Fullstack Web Developer']);
  });

  it('a public web address only', () => {
    expect(SiteAddressValidator.parse('andy-web.dev').toString()).toBe('https://andy-web.dev/');
    for (const bad of ['javascript:alert(1)', 'localhost:3000', 'http://192.168.1.1', 'ftp://x.com', 'nohost']) expect(() => SiteAddressValidator.parse(bad), bad).toThrow();
  });

  it('puts it together from the page, its sitemap and its sheets', async () => {
    const fetchImpl = (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/sitemap.xml')) return Promise.resolve(new Response('<urlset><url><loc>https://www.example.com/</loc></url><url><loc>https://example.com/about</loc></url><url><loc>https://other.com/x</loc></url></urlset>'));
      if (url.endsWith('/app.css')) return Promise.resolve(new Response(CSS));
      const res = new Response(PAGE, { headers: { 'x-vercel-id': 'fra1::x' } });
      Object.defineProperty(res, 'url', { value: 'https://example.com/' });
      return Promise.resolve(res);
    };
    const facts = await new WebScoutClient({ fetchImpl }).scout('example.com');
    expect(facts).toMatchObject({
      url: 'https://example.com/', title: 'Andy — Fullstack Web Developer', lang: 'en', platform: 'Next.js', host: 'Vercel',
      pages: ['/', '/about'], sitemapPages: 2, animations: 2, canvases: 1, videos: 1,
      feeds: ['https://example.com/feed.xml'], github: ['https://github.com/andy/portfolio'], icon: 'https://example.com/icon.svg',
    });
    expect(facts.fonts[0]).toBe('JetBrains Mono');
    expect(facts.colors[0]).toBe('#0a0e14');
  });
});

describe('the interview\'s next question', () => {
  it('is read from the model\'s words, or the interview is done', () => {
    expect(jsonOf('Sure! {"done": true} hope that helps')).toEqual({ done: true });
    expect(questionOf(jsonOf('{"done": false, "question": "Is the code on GitHub?", "options": ["Yes", "No"], "connect": "github"}'))).toEqual({
      done: false, question: { question: 'Is the code on GitHub?', hint: null, options: ['Yes', 'No'], multi: false, other: true, connect: 'github' },
    });
    expect(questionOf({ done: false, question: 'One option only?', options: ['Yes'] }), 'fewer than two options: done').toEqual({ done: true });
    expect(questionOf(null)).toEqual({ done: true });
    const many = questionOf({ question: 'Q', options: Array.from({ length: 9 }, (_, n) => `o${n}`) });
    expect(many.done ? [] : many.question.options, 'five options at most').toHaveLength(5);
  });

  it('is asked in the language the person picked, of who they are — Anthropic\'s Haiku thinking a little, no sampling set', async () => {
    interface IBody { system?: { text: string }[]; messages: { content: { text: string }[] }[]; temperature?: number; output_config?: { effort?: string } }
    const sent: IBody[] = [];
    const fake = ((_url: string, init: RequestInit) => {
      sent.push(JSON.parse(init.body as string) as IBody);
      return Promise.resolve(new Response(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', stop_reason: 'end_turn', stop_sequence: null,
        content: [{ type: 'text', text: 'Sure: {"done": true}' }], usage: { input_tokens: 10, output_tokens: 5 },
      })));
    }) as unknown as typeof fetch;
    const model = { keys: { anthropic: 'sk-ant' }, model: 'claude-haiku-5-5' };
    expect(await nextQuestion(model, { answers: [], facts: null, asked: 0, language: 'Russian', role: 'owner' }, fake)).toEqual({ done: true });
    const user = sent[0].messages[0].content[0].text;
    expect(user).toContain('Ask in: Russian');
    expect(user).toContain('not technical');
    expect(sent[0].system?.[0].text).toContain('You run a short interview');
    expect(sent[0].temperature).toBeUndefined();
    expect(sent[0].output_config?.effort).toBe('low');
    await nextQuestion(model, { answers: [], facts: null, asked: 0 }, fake);
    expect(sent[1].messages[0].content[0].text, 'nothing said: nothing added').toMatch(/^What the scouting found/);
  });
});

describe('pictures for a model', () => {
  it('a JPEG\'s size from its frame header', () => {
    // SOI, an APP0 segment of 16 bytes, then a baseline frame of 1280 × 5779
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...new Array<number>(14).fill(0), 0xff, 0xc0, 0x00, 0x11, 0x08, 0x16, 0x93, 0x05, 0x00, 0x03]);
    expect(JpegInspector.measure(bytes.buffer)).toEqual({ width: 1280, height: 5779 });
    expect(JpegInspector.measure(new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer)).toBeNull();
  });
});
