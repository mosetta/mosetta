// A SMALL MARKDOWN READER for the documentation the doc comments make: headings, paragraphs,
// fenced code, lists, quotes, tables, inline code, emphasis, links — and the explicit `<a id>`
// anchors the renderer of @mosetta/build/docs writes, kept as they are. One reading into blocks
// (markdownBlocks), drawn as HTML here and as a page's blocks by the docs site's composer. Enough
// for text written in code comments; a full CommonMark engine is not what a repository tool should carry.

const escape = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** inline Markdown of one line or paragraph: code first (its insides are literal), then the rest */
export function inline(text) {
  const parts = String(text).split(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/);
  // split with a capturing group alternates: text, ticks, code, text, ticks, code…
  let out = '';
  for (let i = 0; i < parts.length; i += 3) {
    out += plainInline(parts[i]);
    if (i + 2 < parts.length) out += `<code>${escape(parts[i + 2])}</code>`;
  }
  return out;
}

/** inline markup outside code: anchors kept, links, strong, emphasis, strike */
function plainInline(text) {
  const anchors = [];
  let html = escape(String(text).replace(/<a id="([\w.-]+)" name="[\w.-]+"><\/a>/g, (m, id) => {
    anchors.push(id);
    return `\u0000${anchors.length - 1}\u0000`;
  }));
  html = html
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, src) => `<img alt="${alt}" src="${src}">`)
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, words, href) => `<a href="${href}">${words}</a>`)
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '<strong>$2</strong>')
    .replace(/(^|[\s(])\*(?=\S)([^*]*?\S)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])_(?=\S)([^_]*?\S)_(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
  return html.replace(/\u0000(\d+)\u0000/g, (m, i) => `<a id="${anchors[Number(i)]}"></a>`);
}

const FENCE_RE = /^(\s*)(```|~~~)\s*([\w+-]*)\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const UL_RE = /^(\s*)[-*+]\s+(.*)$/;
const OL_RE = /^(\s*)\d+[.)]\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const ANCHOR_LINE_RE = /^\s*<a id="([\w.-]+)" name="[\w.-]+"><\/a>\s*$/;

/** a table row's cells (outer pipes optional; `\|` is a literal pipe) */
const cellsOf = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

/**
 * @typedef {{ type: 'heading', level: number, text: string }
 *   | { type: 'paragraph', text: string }
 *   | { type: 'code', language: string, code: string }
 *   | { type: 'anchor', id: string }
 *   | { type: 'rule' }
 *   | { type: 'quote', markdown: string }
 *   | { type: 'list', ordered: boolean, items: string[] }
 *   | { type: 'table', head: string[], rows: string[][] }} TMarkdownBlock
 */

/**
 * The Markdown text as blocks, in order: what a renderer draws — HTML here, a page's blocks in
 * the docs site's composer. Inline marks stay as written, in each block's text.
 * @param {string} markdown
 * @returns {TMarkdownBlock[]}
 */
export function markdownBlocks(markdown) {
  const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n');
  /** @type {TMarkdownBlock[]} */
  const out = [];
  let i = 0;
  const paragraph = [];
  const flush = () => {
    if (paragraph.length) out.push({ type: 'paragraph', text: paragraph.join(' ') });
    paragraph.length = 0;
  };
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      flush();
      i += 1;
      continue;
    }
    const fence = FENCE_RE.exec(line);
    if (fence) {
      flush();
      const code = [];
      i += 1;
      while (i < lines.length && !(lines[i].trim().startsWith(fence[2]) && lines[i].trim().length === fence[2].length)) {
        code.push(lines[i]);
        i += 1;
      }
      i += 1;
      out.push({ type: 'code', language: fence[3], code: code.join('\n') });
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      flush();
      out.push({ type: 'heading', level: heading[1].length, text: heading[2] });
      i += 1;
      continue;
    }
    const anchor = ANCHOR_LINE_RE.exec(line);
    if (anchor) {
      flush();
      out.push({ type: 'anchor', id: anchor[1] });
      i += 1;
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      out.push({ type: 'rule' });
      i += 1;
      continue;
    }
    if (line.trimStart().startsWith('>')) {
      flush();
      const quoted = [];
      while (i < lines.length && lines[i].trimStart().startsWith('>')) {
        quoted.push(lines[i].trimStart().replace(/^>\s?/, ''));
        i += 1;
      }
      out.push({ type: 'quote', markdown: quoted.join('\n') });
      continue;
    }
    if (UL_RE.test(line) || OL_RE.test(line)) {
      flush();
      const ordered = OL_RE.test(line);
      const re = ordered ? OL_RE : UL_RE;
      const items = [];
      while (i < lines.length) {
        const m = re.exec(lines[i]);
        if (m) {
          items.push([m[2]]);
          i += 1;
          continue;
        }
        // a continuation line of the last item (indented, not blank)
        if (items.length && lines[i].trim() && /^\s+/.test(lines[i]) && !UL_RE.test(lines[i]) && !OL_RE.test(lines[i])) {
          items[items.length - 1].push(lines[i].trim());
          i += 1;
          continue;
        }
        break;
      }
      out.push({ type: 'list', ordered, items: items.map((parts) => parts.join(' ')) });
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1])) {
      flush();
      const head = cellsOf(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(cellsOf(lines[i]));
        i += 1;
      }
      out.push({ type: 'table', head, rows });
      continue;
    }
    paragraph.push(line.trim());
    i += 1;
  }
  flush();
  return out;
}

/**
 * The Markdown text as HTML. `headingId(level, text)` may give a heading an id (undefined — none);
 * `onHeading(level, text, id)` hears every heading (a table of contents).
 * @param {string} markdown
 * @param {{ headingId?: (level: number, text: string) => string | undefined,
 *   onHeading?: (level: number, text: string, id: string | undefined) => void }} [options]
 */
export function markdownToHtml(markdown, { headingId = () => undefined, onHeading = () => {} } = {}) {
  return markdownBlocks(markdown).map((block) => {
    switch (block.type) {
      case 'heading': {
        const id = headingId(block.level, block.text);
        onHeading(block.level, block.text, id);
        return `<h${block.level}${id ? ` id="${id}"` : ''}>${inline(block.text)}</h${block.level}>`;
      }
      case 'paragraph': return `<p>${inline(block.text)}</p>`;
      case 'code': return `<pre><code${block.language ? ` class="language-${block.language}"` : ''}>${escape(block.code)}</code></pre>`;
      case 'anchor': return `<a id="${block.id}"></a>`;
      case 'rule': return '<hr>';
      case 'quote': return `<blockquote>${markdownToHtml(block.markdown)}</blockquote>`;
      case 'list': {
        const tag = block.ordered ? 'ol' : 'ul';
        return `<${tag}>${block.items.map((item) => `<li>${inline(item)}</li>`).join('')}</${tag}>`;
      }
      case 'table': return `<table><thead><tr>${block.head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${block.rows.map((r) => `<tr>${block.head.map((c, k) => `<td>${inline(r[k] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
      default: return '';
    }
  }).join('\n');
}
