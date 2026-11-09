// A SMALL MARKDOWN RENDERER for the documentation the doc comments make: headings, paragraphs,
// fenced code, lists, quotes, tables, inline code, emphasis, links — and the explicit `<a id>`
// anchors the renderer of @mosetta/build/docs writes, kept as they are. Enough for text written
// in code comments; a full CommonMark engine is not what a repository tool should carry.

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

/** a table row's cells (outer pipes optional; `\|` is a literal pipe) */
const cellsOf = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

/**
 * The Markdown text as HTML. `headingId(level, text)` may give a heading an id (undefined — none);
 * `onHeading(level, text, id)` hears every heading (a table of contents).
 * @param {string} markdown
 * @param {{ headingId?: (level: number, text: string) => string | undefined,
 *   onHeading?: (level: number, text: string, id: string | undefined) => void }} [options]
 */
export function markdownToHtml(markdown, { headingId = () => undefined, onHeading = () => {} } = {}) {
  const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  const paragraph = [];
  const flush = () => {
    if (paragraph.length) out.push(`<p>${inline(paragraph.join(' '))}</p>`);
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
      out.push(`<pre><code${fence[3] ? ` class="language-${fence[3]}"` : ''}>${escape(code.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      flush();
      const level = heading[1].length;
      const id = headingId(level, heading[2]);
      onHeading(level, heading[2], id);
      out.push(`<h${level}${id ? ` id="${id}"` : ''}>${inline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }
    if (/^\s*<a id="[\w.-]+" name="[\w.-]+"><\/a>\s*$/.test(line)) {
      flush();
      out.push(plainInline(line.trim()));
      i += 1;
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      out.push('<hr>');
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
      out.push(`<blockquote>${markdownToHtml(quoted.join('\n'))}</blockquote>`);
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
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((parts) => `<li>${inline(parts.join(' '))}</li>`).join('')}</${tag}>`);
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
      out.push(`<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((c, k) => `<td>${inline(r[k] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    paragraph.push(line.trim());
    i += 1;
  }
  flush();
  return out.join('\n');
}
