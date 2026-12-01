// A SMALL MARKDOWN READER for the documentation the doc comments make: headings, paragraphs,
// fenced code, lists, quotes, tables, inline code, emphasis, links — plus generative doc
// directives (`@preview`, `@callout`, ```preview, ```callout) and explicit `<a id>` anchors.
// One reading into blocks (markdownBlocks), drawn as HTML here and as live Mosetta tiles by
// the docs site's composer.

const escape = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** valid callout tones matching `apps/docs/tiles/callout` */
export const CALLOUT_TONES = Object.freeze(['why', 'tip', 'note', 'warning']);

const CALLOUT_TONE_SET = new Set(CALLOUT_TONES);
const TILE_ADDRESS_RE = /^[a-z][a-z0-9-]*\/[a-z][A-Za-z0-9-]*$/;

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
    .replace(/(^|[\s(])\*(?=\S)([^*]*?\S)\*(?=[\s).,;:!?]|$)/, '$1<em>$2</em>')
    .replace(/(^|[\s(])_(?=\S)([^_]*?\S)_(?=[\s).,;:!?]|$)/, '$1<em>$2</em>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
  return html.replace(/\u0000(\d+)\u0000/g, (m, i) => `<a id="${anchors[Number(i)]}"></a>`);
}

const FENCE_RE = /^(\s*)(```|~~~)\s*([\w+-]*)(?:\s+(.*))?$/;
const HEADING_RE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const UL_RE = /^(\s*)[-*+]\s+(.*)$/;
const OL_RE = /^(\s*)\d+[.)]\s+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const ANCHOR_LINE_RE = /^\s*<a id="([\w.-]+)" name="[\w.-]+"><\/a>\s*$/;
const PREVIEW_LINE_RE = /^@preview\s+(.+)$/;
const CALLOUT_LINE_RE = /^@callout\s+(.+)$/;

/** a table row's cells (outer pipes optional; `\|` is a literal pipe) */
const cellsOf = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

/** parse a JSON object string for preview props */
function parsePropsObject(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { props: {}, error: null };
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { props: {}, error: 'preview props must be a JSON object' };
    }
    return { props: parsed, error: null };
  } catch (err) {
    return { props: {}, error: `invalid preview props JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** parse a fenced ```preview block body into a structured preview block */
function parsePreviewFence(lines) {
  let tile = '';
  let title = '';
  let caption = '';
  let propsRaw = '';
  let code = '';
  let error = null;
  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) { i += 1; continue; }
    if (trimmed === 'code: |' || trimmed === 'code:|') {
      i += 1;
      const codeLines = [];
      let indent = null;
      while (i < lines.length) {
        const current = lines[i];
        if (current.trim() && !/^\s+/.test(current)) break;
        if (indent === null && current.trim()) indent = current.match(/^(\s+)/)?.[1].length ?? 0;
        codeLines.push(indent ? current.slice(Math.min(indent, current.search(/\S|$/))) : current);
        i += 1;
      }
      code = codeLines.join('\n').trimEnd();
      continue;
    }
    const colon = trimmed.indexOf(':');
    if (colon <= 0) {
      error = error ?? `unexpected line in preview block: ${trimmed}`;
      i += 1;
      continue;
    }
    const key = trimmed.slice(0, colon).trim().toLowerCase();
    const value = trimmed.slice(colon + 1).trim();
    if (key === 'tile') tile = value.replace(/^['"]|['"]$/g, '');
    else if (key === 'title') title = value.replace(/^['"]|['"]$/g, '');
    else if (key === 'caption' || key === 'description') caption = value.replace(/^['"]|['"]$/g, '');
    else if (key === 'props') propsRaw = value;
    else error = error ?? `unknown preview field "${key}"`;
    i += 1;
  }
  if (!tile) error = error ?? 'preview block requires a "tile: <palette>/<name>" field';
  else if (!TILE_ADDRESS_RE.test(tile)) error = error ?? `invalid preview tile address "${tile}" (expected <palette>/<tile>)`;
  const parsedProps = parsePropsObject(propsRaw);
  error = error ?? parsedProps.error;
  return {
    type: 'preview',
    tile,
    title,
    caption,
    props: parsedProps.props,
    propsRaw: propsRaw || '{}',
    code,
    error,
  };
}

/**
 * Parse a one-line `@preview` directive:
 *   `@preview docs/demoCard {"headline":"Hello"}`
 *   `@preview docs/demoCard | Custom Title | {"headline":"Hello"}`
 */
function parsePreviewDirective(rest) {
  const trimmed = rest.trim();
  if (trimmed.includes('|')) {
    const parts = trimmed.split('|').map((p) => p.trim());
    const tile = parts[0] ?? '';
    const title = parts[1] ?? '';
    const propsRaw = parts.slice(2).join('|').trim();
    const parsed = parsePropsObject(propsRaw);
    const error = !TILE_ADDRESS_RE.test(tile)
      ? `invalid @preview tile address "${tile}" (expected <palette>/<tile>)`
      : parsed.error;
    return { type: 'preview', tile, title, caption: '', props: parsed.props, propsRaw: propsRaw || '{}', code: '', error };
  }
  const space = trimmed.search(/\s+/);
  const tile = space < 0 ? trimmed : trimmed.slice(0, space);
  const propsRaw = space < 0 ? '' : trimmed.slice(space).trim();
  const parsed = parsePropsObject(propsRaw);
  const error = !TILE_ADDRESS_RE.test(tile)
    ? `invalid @preview tile address "${tile}" (expected <palette>/<tile>)`
    : parsed.error;
  return { type: 'preview', tile, title: '', caption: '', props: parsed.props, propsRaw: propsRaw || '{}', code: '', error };
}

/**
 * Parse a one-line `@callout` directive:
 *   `@callout tip | Title | Body text`
 *   `@callout note Body text without custom title`
 */
function parseCalloutDirective(rest) {
  const trimmed = rest.trim();
  if (trimmed.includes('|')) {
    const [head, title = '', ...bodyParts] = trimmed.split('|').map((p) => p.trim());
    const tone = head.toLowerCase();
    const text = bodyParts.join(' | ').trim();
    const error = !CALLOUT_TONE_SET.has(tone)
      ? `unknown @callout tone "${head}" (expected ${CALLOUT_TONES.join(', ')})`
      : (!text && !title ? '@callout requires text' : null);
    return { type: 'callout', tone: CALLOUT_TONE_SET.has(tone) ? tone : 'note', title, text, error };
  }
  const space = trimmed.search(/\s+/);
  const head = (space < 0 ? trimmed : trimmed.slice(0, space)).toLowerCase();
  const text = space < 0 ? '' : trimmed.slice(space).trim();
  const error = !CALLOUT_TONE_SET.has(head)
    ? `unknown @callout tone "${head}" (expected ${CALLOUT_TONES.join(', ')})`
    : (!text ? '@callout requires body text' : null);
  return { type: 'callout', tone: CALLOUT_TONE_SET.has(head) ? head : 'note', title: '', text, error };
}

/** parse a fenced ```callout <tone> [title] block */
function parseCalloutFence(meta, lines) {
  const trimmed = String(meta ?? '').trim();
  const space = trimmed.search(/\s+/);
  const head = (space < 0 ? trimmed : trimmed.slice(0, space)).toLowerCase();
  const title = space < 0 ? '' : trimmed.slice(space).trim();
  const text = lines.join('\n').trim();
  const tone = head || 'note';
  const error = !CALLOUT_TONE_SET.has(tone)
    ? `unknown callout tone "${tone}" (expected ${CALLOUT_TONES.join(', ')})`
    : (!text ? 'callout block requires body text' : null);
  return { type: 'callout', tone: CALLOUT_TONE_SET.has(tone) ? tone : 'note', title, text, error };
}

/**
 * @typedef {{ type: 'heading', level: number, text: string }
 *   | { type: 'paragraph', text: string }
 *   | { type: 'code', language: string, code: string }
 *   | { type: 'preview', tile: string, title: string, caption: string, props: Record<string, unknown>, propsRaw: string, code: string, error: string | null }
 *   | { type: 'callout', tone: string, title: string, text: string, error: string | null }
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
    const previewDirective = PREVIEW_LINE_RE.exec(line.trim());
    if (previewDirective) {
      flush();
      out.push(parsePreviewDirective(previewDirective[1]));
      i += 1;
      continue;
    }
    const calloutDirective = CALLOUT_LINE_RE.exec(line.trim());
    if (calloutDirective) {
      flush();
      out.push(parseCalloutDirective(calloutDirective[1]));
      i += 1;
      continue;
    }
    const fence = FENCE_RE.exec(line);
    if (fence) {
      flush();
      const bodyLines = [];
      i += 1;
      while (i < lines.length && !(lines[i].trim().startsWith(fence[2]) && lines[i].trim().length === fence[2].length)) {
        bodyLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      const lang = fence[3];
      if (lang === 'preview') {
        out.push(parsePreviewFence(bodyLines));
      } else if (lang === 'callout') {
        out.push(parseCalloutFence(fence[4] ?? '', bodyLines));
      } else {
        out.push({ type: 'code', language: lang, code: bodyLines.join('\n') });
      }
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
      case 'preview': {
        const head = block.title ? `<strong>${inline(block.title)}</strong> ` : '';
        const caption = block.caption ? `<p class="doc-preview__caption">${inline(block.caption)}</p>` : '';
        const snippet = block.code || JSON.stringify({ tile: block.tile, settings: block.props }, null, 2);
        return `<figure class="doc-preview" data-tile="${escape(block.tile)}"><figcaption>${head}<code>${escape(block.tile)}</code></figcaption>${caption}<pre><code>${escape(snippet)}</code></pre></figure>`;
      }
      case 'callout': {
        const head = block.title ? `<strong>${inline(block.title)}</strong>` : `<strong>${escape(block.tone)}</strong>`;
        const body = block.text ? `<p>${inline(block.text)}</p>` : '';
        return `<aside class="doc-callout doc-callout--${escape(block.tone)}">${head}${body}</aside>`;
      }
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
