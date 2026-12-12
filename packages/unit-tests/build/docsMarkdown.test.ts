// The docs tool's small Markdown renderer (tools/docs/markdown.mjs): what the doc comments produce
// — headings, paragraphs, fenced code, lists, quotes, tables, inline marks, links — and the explicit
// anchors the scanner writes, kept as they are.
import { describe, expect, it } from 'vitest';
import { inline, markdownBlocks, markdownToHtml } from '../../../tools/docs/markdown.mjs';

describe('the docs tool renders Markdown', () => {
  it('inline marks: code is literal, links, strong and emphasis, anchors kept', () => {
    expect(inline('a `b <c>` and **d** with *e* and [f](#g)')).toBe('a <code>b &lt;c&gt;</code> and <strong>d</strong> with <em>e</em> and <a href="#g">f</a>');
    expect(inline('x * y and snake_case_name stay')).toBe('x * y and snake_case_name stay');
    expect(inline('<a id="k" name="k"></a>## no')).toBe('<a id="k"></a>## no');
  });

  it('blocks: headings with ids, paragraphs, fences escaped, lists with continuation, quotes, rules, tables', () => {
    const md = [
      '# Title',
      'One line',
      'two lines.',
      '',
      '```ts',
      'const a = 1 < 2; // # not a heading',
      '```',
      '',
      '- first',
      '  goes on',
      '- second `x`',
      '',
      '1. one',
      '2) two',
      '',
      '> quoted *words*',
      '',
      '---',
      '',
      '| a | b |',
      '|---|---|',
      '| 1 \\| 2 | `c` |',
      '| 3 |',
    ].join('\n');
    const seen: [number, string, string | undefined][] = [];
    const html = markdownToHtml(md, { headingId: (level, text) => `${level}-${text.toLowerCase()}`, onHeading: (level, text, id) => seen.push([level, text, id]) });
    expect(seen).toEqual([[1, 'Title', '1-title']]);
    expect(html).toBe([
      '<h1 id="1-title">Title</h1>',
      '<p>One line two lines.</p>',
      '<pre><code class="language-ts">const a = 1 &lt; 2; // # not a heading</code></pre>',
      '<ul><li>first goes on</li><li>second <code>x</code></li></ul>',
      '<ol><li>one</li><li>two</li></ol>',
      '<blockquote><p>quoted <em>words</em></p></blockquote>',
      '<hr>',
      '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1 | 2</td><td><code>c</code></td></tr><tr><td>3</td><td></td></tr></tbody></table>',
    ].join('\n'));
  });

  it('an anchor line stands alone and a heading without an id has none', () => {
    expect(markdownToHtml('<a id="m--s" name="m--s"></a>\n## Section')).toBe('<a id="m--s"></a>\n<h2>Section</h2>');
  });

  it('keeps fenced examples and the blocks following them out of list item text', () => {
    const markdown = [
      '- Run this example:',
      '  ```bash',
      '  command \\',
      '    --flag',
      '  ```',
      '- Or use the API.',
      '  - See the next section.',
      '',
      '## Next section',
    ].join('\n');

    expect(markdownToHtml(markdown, { headingId: () => 'next-section' })).toBe([
      '<ul><li>Run this example:</li></ul>',
      '<pre><code class="language-bash">command \\\n  --flag</code></pre>',
      '<ul><li>Or use the API.</li><li>See the next section.</li></ul>',
      '<h2 id="next-section">Next section</h2>',
    ].join('\n'));
  });

  it('parses generative @preview and @callout directives and fenced blocks', () => {
    const md = [
      '@preview @mosetta/docs/demoCard | Live Card | {"headline":"Hello","compact":true}',
      '',
      '```preview',
      'tile: @mosetta/ui-kit-react/button',
      'title: Interactive Button',
      'caption: Try editing props live.',
      'props: {"text":"Click me","variant":"default"}',
      'code: |',
      '  <Mosaic blueprint={bp} />',
      '```',
      '',
      '@callout tip | Zero Rebuilds | Pages are JSON trees.',
      '',
      '```callout warning Watch out',
      'Always validate props.',
      '```',
    ].join('\n');
    const blocks = markdownBlocks(md);
    expect(blocks).toEqual([
      {
        type: 'preview',
        tile: '@mosetta/docs/demoCard',
        title: 'Live Card',
        caption: '',
        props: { headline: 'Hello', compact: true },
        propsRaw: '{"headline":"Hello","compact":true}',
        code: '',
        error: null,
      },
      {
        type: 'preview',
        tile: '@mosetta/ui-kit-react/button',
        title: 'Interactive Button',
        caption: 'Try editing props live.',
        props: { text: 'Click me', variant: 'default' },
        propsRaw: '{"text":"Click me","variant":"default"}',
        code: '<Mosaic blueprint={bp} />',
        error: null,
      },
      {
        type: 'callout',
        tone: 'tip',
        title: 'Zero Rebuilds',
        text: 'Pages are JSON trees.',
        error: null,
      },
      {
        type: 'callout',
        tone: 'warning',
        title: 'Watch out',
        text: 'Always validate props.',
        error: null,
      },
    ]);
    const html = markdownToHtml(md);
    expect(html).toContain('class="doc-preview" data-tile="@mosetta/docs/demoCard"');
    expect(html).toContain('class="doc-callout doc-callout--tip"');
    expect(html).toContain('&lt;Mosaic blueprint={bp} /&gt;');
  });

  it('reports syntax errors on malformed @preview and @callout directives', () => {
    const blocks = markdownBlocks([
      '@preview invalid-address {}',
      '@preview @mosetta/docs/demoCard {not-json}',
      '@callout bogus | Title | Body',
    ].join('\n'));
    expect(blocks[0]).toMatchObject({ type: 'preview', error: expect.stringContaining('invalid @preview tile address') });
    expect(blocks[1]).toMatchObject({ type: 'preview', error: expect.stringContaining('invalid preview props JSON') });
    expect(blocks[2]).toMatchObject({ type: 'callout', error: expect.stringContaining('unknown @callout tone') });
  });

  it('parses @diagram, standalone images, tabs, steps, cards, and code title metadata', () => {
    const md = [
      '@diagram ./arch.jpg | System Map | How palettes and blueprints connect.',
      '',
      '![Render tree caption](../docs-assets/tree.jpg "Frontend Tree")',
      '',
      '```ts title="tiles/card/card.component.tsx"',
      'export const x = 1;',
      '```',
      '',
      '```tabs',
      '=== npm bash',
      'npm create mosetta@latest',
      '=== pnpm bash',
      'pnpm create mosetta@latest',
      '```',
      '',
      '```steps',
      '### Install',
      'Run the scaffold command.',
      '### Publish',
      'Push your first tile.',
      '```',
      '',
      '```cards',
      '- [Architecture](/frontend-architecture) | code | Learn the render tree.',
      '- [Quick Start](/quick-start) | Start in 5 minutes.',
      '```',
    ].join('\n');
    const blocks = markdownBlocks(md);
    expect(blocks).toEqual([
      { type: 'diagram', src: './arch.jpg', alt: 'System Map', title: 'System Map', caption: 'How palettes and blueprints connect.', error: null },
      { type: 'diagram', src: '../docs-assets/tree.jpg', alt: 'Render tree caption', title: 'Frontend Tree', caption: 'Render tree caption', error: null },
      { type: 'code', language: 'ts', title: 'tiles/card/card.component.tsx', code: 'export const x = 1;' },
      {
        type: 'tabs',
        items: [
          { label: 'npm', language: 'bash', code: 'npm create mosetta@latest' },
          { label: 'pnpm', language: 'bash', code: 'pnpm create mosetta@latest' },
        ],
        error: null,
      },
      {
        type: 'steps',
        items: [
          { title: 'Install', body: 'Run the scaffold command.' },
          { title: 'Publish', body: 'Push your first tile.' },
        ],
        error: null,
      },
      {
        type: 'cards',
        items: [
          { title: 'Architecture', href: '/frontend-architecture', icon: 'code', description: 'Learn the render tree.' },
          { title: 'Quick Start', href: '/quick-start', icon: 'arrow', description: 'Start in 5 minutes.' },
        ],
        error: null,
      },
    ]);
    const html = markdownToHtml(md);
    expect(html).toContain('class="doc-diagram"');
    expect(html).toContain('class="doc-tabs"');
    expect(html).toContain('class="doc-steps"');
    expect(html).toContain('class="doc-cards"');
  });
});
