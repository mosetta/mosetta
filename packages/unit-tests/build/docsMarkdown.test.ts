// The docs tool's small Markdown renderer (tools/docs/markdown.mjs): what the doc comments produce
// — headings, paragraphs, fenced code, lists, quotes, tables, inline marks, links — and the explicit
// anchors the scanner writes, kept as they are.
import { describe, expect, it } from 'vitest';
import { inline, markdownToHtml } from '../../../tools/docs/markdown.mjs';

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
});
