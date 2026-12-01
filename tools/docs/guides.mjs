// CONCEPTUAL GUIDES FOR THE DOCS SITE: reads ordered Markdown files with lightweight YAML
// frontmatter (`title`, `shortTitle`, `group`, `description`, `slug`, `order`) from
// `apps/docs/guides/` so `sitePages.mjs` can render a full conceptual layer alongside the
// code-gathered package reference.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_GUIDES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../apps/docs/guides');

/**
 * Parse a minimal frontmatter block (`---\nkey: value\n---\n`) at the start of a Markdown file.
 * @param {string} raw
 * @returns {{ meta: Record<string, string>, body: string }}
 */
export function parseFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { meta: {}, body: raw };
  /** @type {Record<string, string>} */
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    if (key) meta[key] = val;
  }
  return { meta, body: match[2].trimStart() };
}

/**
 * Gather conceptual guides from `dir`, sorted by `order` then `slug`.
 * @param {string} [dir]
 * @returns {{ slug: string, title: string, shortTitle: string, group: string, description: string, order: number, file: string, markdown: string }[]}
 */
export function gatherGuides(dir = DEFAULT_GUIDES_DIR) {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'));
  const guides = entries.map((entry) => {
    const raw = fs.readFileSync(path.join(dir, entry.name), 'utf8');
    const { meta, body } = parseFrontmatter(raw);
    const fallbackSlug = entry.name.replace(/\.md$/, '');
    const slug = (meta.slug || fallbackSlug).replace(/^\/+/, '');
    const order = Number.isFinite(Number(meta.order)) ? Number(meta.order) : 999;
    return {
      slug,
      title: meta.title || slug,
      shortTitle: meta.shortTitle || meta.title || slug,
      group: meta.group || 'Guides',
      description: meta.description || '',
      order,
      file: `apps/docs/guides/${entry.name}`,
      markdown: body,
    };
  });
  return guides.sort((a, b) => a.order - b.order || a.slug.localeCompare(b.slug));
}
