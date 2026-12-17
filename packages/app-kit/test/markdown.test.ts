// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { SafeMarkdown, SafeMarkdownView } from '../src/markdown';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function renderMarkdown(source: string, className?: string): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(createElement(SafeMarkdownView, { source, className, testId: 'md-root' }));
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('@mosetta/app-kit/markdown', () => {
  it('renders headings h1-h6, lists, blockquotes, inline code, fenced code, emphasis, hr, and safe links', () => {
    const md = [
      '# H1 Title',
      '## H2 Title',
      '### H3 Title',
      '#### H4 Title',
      '##### H5 Title',
      '###### H6 Title',
      '',
      'Use **bold**, __strong__, *italic*, _em_, ~~deprecated~~, and `pnpm check`.',
      'Second line in paragraph.',
      'Read [Mosetta Docs](https://docs.mosetta.dev/guides), [Support](mailto:team@mosetta.dev), or https://mosetta.dev/status.',
      '',
      '- First item with `code`',
      '- Second item',
      '',
      '1. Step one',
      '2. Step two',
      '',
      '> Keep Layer 1 thin.',
      '> Second quote line.',
      '',
      '```ts',
      'const x = "<script>alert(1)</script>";',
      '```',
      '',
      '~~~',
      'plain fence',
      '~~~',
      '',
      '---',
    ].join('\n');

    const host = renderMarkdown(md, 'custom-md');
    expect(host.querySelector('.nc-md.custom-md')).not.toBeNull();
    expect(host.querySelector('h1')?.textContent).toBe('H1 Title');
    expect(host.querySelector('h2')?.textContent).toBe('H2 Title');
    expect(host.querySelector('h3')?.textContent).toBe('H3 Title');
    expect(host.querySelector('h4')?.textContent).toBe('H4 Title');
    expect(host.querySelector('h5')?.textContent).toBe('H5 Title');
    expect(host.querySelector('h6')?.textContent).toBe('H6 Title');
    expect(host.querySelectorAll('strong')).toHaveLength(2);
    expect(host.querySelectorAll('em')).toHaveLength(2);
    expect(host.querySelector('del')?.textContent).toBe('deprecated');
    expect(host.querySelector('br')).not.toBeNull();
    expect(host.querySelectorAll('ul li')).toHaveLength(2);
    expect(host.querySelectorAll('ol li')).toHaveLength(2);
    expect(host.querySelector('blockquote')?.textContent).toContain('Keep Layer 1 thin.');
    expect(host.querySelector('.nc-md__code-lang')?.textContent).toBe('ts');
    expect(host.querySelectorAll('pre code')[0]?.textContent).toBe('const x = "<script>alert(1)</script>";');
    expect(host.querySelectorAll('pre code')[1]?.textContent).toBe('plain fence');
    expect(host.querySelector('hr')).not.toBeNull();

    const links = Array.from(host.querySelectorAll<HTMLAnchorElement>('a'));
    expect(links).toHaveLength(3);
    expect(links[0].href).toBe('https://docs.mosetta.dev/guides');
    expect(links[0].target).toBe('_blank');
    expect(links[0].rel).toBe('noopener noreferrer');
    expect(links[1].href).toBe('mailto:team@mosetta.dev');
    expect(links[1].target).toBe('');
    expect(links[2].href).toBe('https://mosetta.dev/status');
  });

  it('neutralizes XSS vectors: javascript:, data:, vbscript:, file:, raw HTML tags, event handlers, and control chars', () => {
    const payloads = [
      '<script>alert("xss")</script>',
      '<img src="x" onerror="alert(1)">',
      '<svg onload=alert(1)>',
      '<iframe src="javascript:alert(1)"></iframe>',
      '<a href="javascript:alert(1)">raw-html-link</a>',
      '[click-js](javascript:alert(1))',
      '[click-mixed](JaVaScRiPt:alert(2))',
      '[click-ctrl](java\nscript:alert(3))',
      '[click-tab](java\tscript:alert(4))',
      '[click-null](https://example.com/\u0000x)',
      '[click-data](data:text/html,<script>alert(5)</script>)',
      '[click-vbs](vbscript:msgbox(6))',
      '[click-file](file:///etc/passwd)',
      '[click-proto-rel](//evil.example/payload)',
      '[click-mailto-bad](mailto:javascript:alert(1))',
      '[click-mailto-slashes](mailto://evil.example)',
      '[click-mailto-empty](mailto:)',
      '![bad-img](javascript:alert(7))',
    ].join('\n\n');

    const host = renderMarkdown(payloads);
    expect(host.querySelectorAll('script')).toHaveLength(0);
    expect(host.querySelectorAll('img')).toHaveLength(0);
    expect(host.querySelectorAll('svg')).toHaveLength(0);
    expect(host.querySelectorAll('iframe')).toHaveLength(0);
    expect(host.querySelectorAll('a')).toHaveLength(0);
    expect(host.querySelector('[onerror]')).toBeNull();
    expect(host.querySelector('[onload]')).toBeNull();
    expect(host.textContent).toContain('<script>alert("xss")</script>');
    expect(host.textContent).toContain('click-js');
    expect(host.textContent).toContain('click-mailto-bad');
  });

  it('validates sanitizeHref for http, https, mailto and rejects unsafe protocols deterministically', () => {
    expect(SafeMarkdown.sanitizeHref('https://github.com/mosetta/editor')).toBe('https://github.com/mosetta/editor');
    expect(SafeMarkdown.sanitizeHref('http://example.com/path?a=1#h')).toBe('http://example.com/path?a=1#h');
    expect(SafeMarkdown.sanitizeHref('mailto:hello@mosetta.dev?subject=Hi')).toBe('mailto:hello@mosetta.dev?subject=Hi');
    expect(SafeMarkdown.sanitizeHref('javascript:alert(1)')).toBeNull();
    expect(SafeMarkdown.sanitizeHref('java\nscript:alert(1)')).toBeNull();
    expect(SafeMarkdown.sanitizeHref('java\nscript:alert(2)')).toBeNull();
    expect(SafeMarkdown.sanitizeHref('data:text/html,hi')).toBeNull();
    expect(SafeMarkdown.sanitizeHref('//evil.example')).toBeNull();
    expect(SafeMarkdown.sanitizeHref('/relative/path')).toBeNull();
    expect(SafeMarkdown.sanitizeHref('mailto:not-an-email')).toBeNull();
    expect(SafeMarkdown.sanitizeHref('')).toBeNull();
  });

  it('builds plain excerpts and caps nested inline delimiter depth safely', () => {
    const deep = '*****deep*****';
    expect(SafeMarkdown.parse(deep)).toHaveLength(1);
    const md = '# Heading\n\nSome **bold** [link](https://mosetta.dev) and `code`.\n\n```js\nconst a = 1;\n```';
    expect(SafeMarkdown.toPlainExcerpt(md, 200)).toBe('Heading Some bold link and code. [code]');
    expect(SafeMarkdown.toPlainExcerpt(md, 20)).toBe('Heading Some bold l…');
  });
});
