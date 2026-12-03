import { path } from './nodeApi.mjs';
import { tileBaseOf } from './moduleName.mjs';

/**
 * @typedef {{ kind: string, title: string, anchor: string, body: string, file?: string, line: number }} TDocSection
 * @typedef {{ file?: string, line: number | null, message: string }} TDocProblem
 * @typedef {{ kind: 'module' | 'tile', owner: string, slug: string, name: string, address: string, title: string,
 *   summary: string, body: string, line: number | null, sections: TDocSection[], files: string[], problems: TDocProblem[] }} TDocModule
 */

/**
 * @doc Documentation from the code
 *
 * A source file documents itself in block comments that open with `/**` and one of five tags on
 * the first line; every other comment in the file is for whoever edits the code and is never
 * published. The build renders a
 * tile's comments into a Markdown page shipped beside the tile (`<id>.doc.md`, named by its
 * descriptor's `doc`, with its settings schema as a table at the end); a palette gets a page of its
 * blocks (`doc.md`); a repository's docs tool renders a package's comments into its `docs.md` and
 * every package's into one document. Pure string work over the file port — no node, no TypeScript —
 * so the same scanner runs in the CLI, in a build container and in a browser build.
 *
 * | tag | what it opens |
 * |---|---|
 * | `@doc Title` | the module's page — what it is; one per module (a file of a package, a tile) |
 * | `@topic Title` | a titled section: how a part of it works |
 * | `@howto Title` | a recipe: the steps to get something done with it |
 * | `@example Title` | a worked example — code in a fence |
 * | `@pitfall Title` | what goes wrong, how to tell, what to do instead |
 *
 * `parseDocComments(text)` reads one file; `docModuleOf(files, identity)` makes a module out of
 * several; `scanDocModules(fileSystem, dir, { owner })` walks a package's sources and
 * `tileDocModule(fileSystem, dir, { brand, name })` reads a tile's folder; `DocIndex` resolves
 * links across modules and lists what is wrong; `renderModule`, `renderPackageDocs`,
 * `renderPaletteDocs` and `renderTileDocs` write Markdown.
 */

/**
 * @topic Addresses and links
 *
 * The body is Markdown. A link is `{@link` + an address, `|words` at will, + `}`; it refers to
 * another module or one of its sections — the address is
 * `#anchor` (this module), `routing#specificity` (a module of the same package or palette),
 * `@mosetta/core/routing#specificity` (a module of a package: its name, then the file's path under
 * `src` without the extension), `@mosetta/ui-kit-react/heading#restyling` (a tile: its package's name, then
 * its name). An anchor is the section's title as a slug — letters and digits kept, the rest a
 * dash. A bare name (`useTile`) finds the one module of that name anywhere in the index; two of
 * them make the link ambiguous, and the index says so.
 */

/**
 * @pitfall What the index refuses
 *
 * `DocIndex.problems()` names, with file and line: a link to a module or section that is not
 * documented, an ambiguous bare name, a second `@doc` in one module, two sections with one
 * anchor, a section without a title, and words that belong to a repository's internal notes
 * (decision numbers, `docs/…` paths) in text that is published. A build never fails on them — it ships
 * the pages it can; the repository's check does.
 */

/** the tags that open a documentation comment, by what they open */
export const DOC_TAGS = Object.freeze(['doc', 'topic', 'howto', 'example', 'pitfall']);

/** what a section's heading is prefixed with, by kind — a topic is plain */
const KIND_LABEL = Object.freeze({ topic: '', howto: 'How to: ', example: 'Example: ', pitfall: 'Pitfall: ' });

/** the files a module may be documented in */
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx', '.css']);

const TAG_LINE_RE = new RegExp(`^@(${DOC_TAGS.join('|')})(?=\\s|$)\\s*(.*)$`);
const LINK_RE = /\{@link\s+([^\s|}]+)\s*(?:\|\s*([^}]*?))?\s*\}/g;
const FENCE_RE = /^\s*(```|~~~)/;

/** a title as an anchor: letters and digits kept, the rest a dash */
export function slugOf(title) {
  return String(title).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
}

/** the first sentence of a Markdown body (its first paragraph, up to the first full stop) */
export function summaryOf(body) {
  const paragraph = String(body).split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !FENCE_RE.test(p) && !/^[#|>-]/.test(p));
  if (!paragraph) return '';
  const oneLine = paragraph.replace(/\s+/g, ' ');
  const stop = oneLine.search(/[.!?](\s|$)/);
  const sentence = stop >= 0 ? oneLine.slice(0, stop + 1) : oneLine;
  return sentence.length > 200 ? `${sentence.slice(0, 197).trimEnd()}…` : sentence;
}

/** the `{@link}` references in a Markdown text: target, words (null — none given) */
export function linksIn(markdown) {
  const links = [];
  for (const m of String(markdown).matchAll(LINK_RE)) links.push({ target: m[1], text: m[2]?.trim() || null, raw: m[0] });
  return links;
}

/** a comment's lines without the ` * ` gutter; the first line is what followed `/**` */
function ungutter(inner) {
  return inner.split(/\r?\n/).map((line) => line.replace(/^\s*\*? ?/, '').replace(/\s+$/, ''));
}

/**
 * The documentation comments of one source text: the module's `@doc` (null — none) and its
 * sections, in order, each with the line it starts at; what is wrong with them as problems.
 */
export function parseDocComments(text) {
  const source = String(text);
  let doc = null;
  const sections = [];
  const problems = [];
  const anchors = new Map();
  let at = 0;
  for (;;) {
    const open = source.indexOf('/**', at);
    if (open < 0) break;
    const close = source.indexOf('*/', open + 3);
    if (close < 0) break;
    at = close + 2;
    const line = source.slice(0, open).split('\n').length;
    const lines = ungutter(source.slice(open + 3, close));
    const first = lines.findIndex((l) => l.trim());
    if (first < 0) continue;
    const tag = TAG_LINE_RE.exec(lines[first].trim());
    if (!tag) continue; // an ordinary comment: for the code's editor, not the documentation
    const [, kind, titleText] = tag;
    const title = titleText.trim();
    const body = lines.slice(first + 1).join('\n').replace(/^\n+|\n+$/g, '');
    if (kind === 'doc') {
      if (doc) problems.push({ line, message: 'a second @doc — a module has one page; make the rest @topic sections' });
      else doc = { title, body, line };
      continue;
    }
    if (!title) {
      problems.push({ line, message: `@${kind} needs a title on its line` });
      continue;
    }
    const anchor = slugOf(title);
    if (anchors.has(anchor)) problems.push({ line, message: `two sections share the anchor #${anchor} ("${title}" and "${anchors.get(anchor)}")` });
    anchors.set(anchor, title);
    sections.push({ kind, title, anchor, body, line });
  }
  return { doc, sections, problems };
}

/**
 * One documented module out of its files ([{ file, text }], the first file's @doc wins): its
 * title (falls back to `name`), body, sections and problems — or null when none of the files
 * documents anything. `owner` is the package name the address starts with.
 * @param {{ file: string, text: string }[]} files
 * @param {{ owner: string, slug: string, name?: string, kind?: 'module' | 'tile' }} identity
 * @returns {TDocModule | null}
 */
export function docModuleOf(files, { owner, slug, name = slug, kind = 'module' }) {
  let doc = null;
  const sections = [];
  const problems = [];
  const anchors = new Map();
  const documented = [];
  for (const { file, text } of files) {
    const parsed = parseDocComments(text);
    if (!parsed.doc && !parsed.sections.length && !parsed.problems.length) continue;
    documented.push(file);
    for (const p of parsed.problems) problems.push({ file, ...p });
    if (parsed.doc) {
      if (doc) problems.push({ file, line: parsed.doc.line, message: `a second @doc — ${doc.file} already opens this module's page` });
      else doc = { ...parsed.doc, file };
    }
    for (const s of parsed.sections) {
      if (anchors.has(s.anchor) && anchors.get(s.anchor) !== file) problems.push({ file, line: s.line, message: `#${s.anchor} is already a section of ${anchors.get(s.anchor)}` });
      anchors.set(s.anchor, file);
      sections.push({ ...s, file });
    }
  }
  if (!documented.length) return null;
  const body = doc?.body ?? '';
  return {
    kind,
    owner,
    slug,
    name,
    address: `${owner}/${slug}`,
    title: doc?.title || name,
    summary: summaryOf(body),
    body,
    line: doc?.line ?? null,
    sections,
    files: documented,
    problems,
  };
}

/** the files a tile is made of, its component side first (its @doc is the tile's page by rule) */
function tileFilesOf(fileSystem, dir, name) {
  const tileBase = tileBaseOf(name);
  const order = (file) => {
    const base = path.basename(file);
    if (base.startsWith(`${tileBase}.component.`)) return 0;
    if (base.startsWith(`${tileBase}.settings.`)) return 1;
    if (base.startsWith(`${tileBase}.editor.`)) return 2;
    if (base.startsWith(`${tileBase}.server.`)) return 3;
    return 4;
  };
  return fileSystem.readDir(dir)
    .filter((e) => !e.isDirectory && SOURCE_EXTENSIONS.has(path.extname(e.name)))
    .map((e) => path.join(dir, e.name))
    .sort((a, b) => order(a) - order(b) || a.localeCompare(b));
}

/**
 * A tile's documentation: the doc comments of every side in its folder (or explicit `files`) as one
 * module addressed `<package>/<name>`. Null when no side documents anything. `files` lists what was
 * read (watched).
 * @param {any} fileSystem
 * @param {string} dir
 * @param {{ brand: string, name: string, files?: string[] | null }} options
 * @returns {{ module: TDocModule | null, files: string[] }}
 */
export function tileDocModule(fileSystem, dir, { brand, name, files: explicitFiles = null }) {
  const files = Array.isArray(explicitFiles) && explicitFiles.length
    ? [...new Set(explicitFiles)].filter((f) => typeof f === 'string' && SOURCE_EXTENSIONS.has(path.extname(f)) && fileSystem.exists(f))
    : tileFilesOf(fileSystem, dir, name);
  const module = docModuleOf(files.map((file) => ({ file: path.basename(file), text: fileSystem.readFile(file, 'utf8') })), { owner: brand, slug: name, kind: 'tile' });
  return { module, files };
}

/** what a source walk leaves out: installed packages, builds, tests, type declarations, fixtures */
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'fixtures', '__tests__']);
const isTestFile = (name) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(name) || name.endsWith('.d.ts') || name.endsWith('.d.mts');

/**
 * The documented modules under `dir` (a package's `src`): one per source file with doc comments,
 * addressed `<owner>/<path under dir without the extension>`. Folders are walked in name order.
 * @returns {TDocModule[]}
 */
export function scanDocModules(fileSystem, dir, { owner }) {
  /** @type {TDocModule[]} */
  const modules = [];
  const walk = (folder, rel) => {
    const entries = [...fileSystem.readDir(folder)].sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const file = path.join(folder, entry.name);
      const relative = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(file, relative);
        continue;
      }
      const ext = path.extname(entry.name);
      if (!SOURCE_EXTENSIONS.has(ext) || isTestFile(entry.name)) continue;
      const slug = relative.slice(0, -ext.length);
      const module = docModuleOf([{ file: relative, text: fileSystem.readFile(file, 'utf8') }], { owner, slug, name: path.basename(slug) });
      if (module) modules.push(module);
    }
  };
  if (fileSystem.exists(dir)) walk(dir, '');
  return modules;
}

/**
 * Every documented module of a set of packages and palettes, by address, and the resolution of
 * `{@link}` targets against them. `add` takes what `scanDocModules` and `tileDocModule` give.
 */
export class DocIndex {
  constructor() {
    /** @type {Map<string, TDocModule>} */
    this.modules = new Map();
    /** @type {Map<string, string[]>} */
    this.byName = new Map();
  }

  /** @param {TDocModule | null} module */
  add(module) {
    if (!module) return this;
    this.modules.set(module.address, module);
    const names = this.byName.get(module.name) ?? [];
    names.push(module.address);
    this.byName.set(module.name, names);
    return this;
  }

  /** the modules of one owner (a package or a palette), in the order they were added */
  of(owner) {
    return [...this.modules.values()].filter((m) => m.owner === owner);
  }

  /**
   * What a link target names, seen from `from`: `{ module, section }` (section null — the module
   * itself), or `{ error }` saying why not.
   * @param {string} target
   * @param {TDocModule | null} [from]
   * @returns {{ module: TDocModule, section: TDocSection | null, error?: undefined } | { error: string, module?: undefined, section?: undefined }}
   */
  resolve(target, from = null) {
    const hash = target.indexOf('#');
    const addressPart = hash >= 0 ? target.slice(0, hash) : target;
    const anchor = hash >= 0 ? target.slice(hash + 1) : null;
    let module = null;
    if (!addressPart) {
      if (!from) return { error: `${target}: an anchor alone names a section of the module it is in` };
      module = from;
    } else if (this.modules.has(addressPart)) {
      module = this.modules.get(addressPart);
    } else if (from && this.modules.has(`${from.owner}/${addressPart}`)) {
      module = this.modules.get(`${from.owner}/${addressPart}`);
    } else {
      const named = this.byName.get(addressPart) ?? [];
      if (named.length > 1) return { error: `${target}: ${named.length} modules are called ${addressPart} — name one: ${named.join(', ')}` };
      if (named.length === 1) module = this.modules.get(named[0]);
    }
    if (!module) return { error: `${target}: no module ${addressPart} is documented` };
    if (anchor === null || anchor === '') return { module, section: null };
    const section = module.sections.find((s) => s.anchor === anchor);
    if (!section) return { error: `${target}: ${module.address} has no section #${anchor}${module.sections.length ? ` — it has ${module.sections.map((s) => `#${s.anchor}`).join(', ')}` : ''}` };
    return { module, section };
  }

  /**
   * What is wrong across the index: every module's own problems, links that lead nowhere, and
   * words that belong to the repository's internal notes (decision numbers, `docs/` paths) in
   * text that is published.
   * @returns {{ address: string, file?: string, line: number | null, message: string }[]}
   */
  problems() {
    /** @type {{ address: string, file?: string, line: number | null, message: string }[]} */
    const out = [];
    for (const module of this.modules.values()) {
      for (const p of module.problems) out.push({ address: module.address, file: p.file, line: p.line, message: p.message });
      const texts = [{ body: module.body, file: module.files[0], line: module.line }, ...module.sections.map((s) => ({ body: s.body, file: s.file, line: s.line }))];
      for (const { body, file, line } of texts) {
        for (const link of linksIn(body)) {
          const found = this.resolve(link.target, module);
          if (found.error) out.push({ address: module.address, file, line, message: `{@link ${link.target}}: ${found.error.slice(link.target.length + 2)}` });
        }
        const internal = /\bADR-\d{4}\b|(?:^|[\s(`])docs\/[\w./-]+/.exec(body);
        if (internal) out.push({ address: module.address, file, line, message: `"${internal[0].trim()}" names the repository's internal notes — published text stands on its own` });
      }
    }
    return out;
  }
}

/** a Markdown table cell: pipes and line breaks tamed */
const cell = (text) => String(text ?? '').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ').trim();

/** how a JSON Schema of one setting reads in a table: its type, the values it allows */
function typeWords(schema) {
  if (!schema || typeof schema !== 'object') return '';
  if (Array.isArray(schema.enum)) return `one of ${schema.enum.map((v) => `\`${JSON.stringify(v)}\``).join(', ')}`;
  if (Array.isArray(schema.anyOf)) return schema.anyOf.map(typeWords).filter(Boolean).join(' or ');
  if (Array.isArray(schema.oneOf)) return schema.oneOf.map(typeWords).filter(Boolean).join(' or ');
  const type = Array.isArray(schema.type) ? schema.type.join(' or ') : schema.type;
  if (type === 'array') return `array of ${typeWords(schema.items) || 'anything'}`;
  if (type === 'object' && schema.additionalProperties && typeof schema.additionalProperties === 'object') return `map of ${typeWords(schema.additionalProperties) || 'anything'}`;
  if (schema.const !== undefined) return `\`${JSON.stringify(schema.const)}\``;
  return type || '';
}

/**
 * A block's settings as a Markdown table from their JSON Schema (the tile descriptor's
 * `settings`): one row per setting — its name, type, whether it is optional or may hold a
 * translation reference, and what it is for. Empty when the schema lists no properties.
 */
export function settingsTable(schema) {
  const properties = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
  if (!properties) return '';
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const rows = Object.entries(properties).map(([name, p]) => {
    const marks = [];
    if (!required.has(name)) marks.push('optional');
    if (p && typeof p === 'object' && p.bindable) marks.push('may be a translation reference');
    if (p && typeof p === 'object' && p.readOnly) marks.push('read-only');
    const type = [typeWords(p), ...marks].filter(Boolean).join(', ');
    return `| \`${name}\` | ${cell(type)} | ${cell(p && typeof p === 'object' ? p.description : '')} |`;
  });
  return ['| setting | type | what it is |', '|---|---|---|', ...rows].join('\n');
}

/** Markdown headings in a body moved down `by` levels — a body's `#` lives under its section */
function shiftHeadings(markdown, by) {
  if (!by) return markdown;
  let fenced = false;
  return markdown.split('\n').map((line) => {
    if (FENCE_RE.test(line)) fenced = !fenced;
    if (fenced) return line;
    const m = /^(#{1,6})(\s)/.exec(line);
    return m ? `${'#'.repeat(Math.min(6, m[1].length + by))}${m[2]}${line.slice(m[0].length)}` : line;
  }).join('\n');
}

/**
 * A body's `{@link}`s as Markdown: `href(target)` gives the address to link to (null — none
 * known here: the words stay, the target follows them in code so a reader knows where to look).
 * @param {string} markdown
 * @param {(target: string) => string | null | undefined} href
 */
export function renderLinks(markdown, href) {
  return String(markdown).replace(LINK_RE, (raw, target, text) => {
    const words = text?.trim() || null;
    const to = href(target);
    const tail = target.replace(/^.*\//, '');
    const fallbackWords = words ?? (tail.startsWith('#') ? tail.slice(1) : tail.replace(/#/, ' › '));
    if (to) return `[${fallbackWords}](${to})`;
    return words ? `${words} (\`${target}\`)` : `\`${target}\``;
  });
}

/** a `#`-heading of `level` */
const heading = (level, text) => `${'#'.repeat(Math.max(1, Math.min(6, level)))} ${text}`;

/** an explicit anchor a Markdown renderer keeps (`<a id>`): where a link into the document lands */
export const anchorTag = (id) => `<a id="${id}" name="${id}"></a>`;

/**
 * A module as Markdown: its title as a heading of `level`, its body, each section under a heading
 * one level deeper (prefixed by kind: "How to:", "Example:", "Pitfall:"; a topic plain), with an
 * explicit anchor before each from `id(module, section)` (undefined — none). `href(target)` says
 * where a `{@link}` leads. `extra` — Markdown appended after the body (a settings table).
 * @param {TDocModule} module
 * @param {{ level?: number, id?: (module: TDocModule, section: TDocSection | null) => string | undefined,
 *   href?: (target: string) => string | null | undefined, extra?: string }} [options]
 */
export function renderModule(module, { level = 1, id = () => undefined, href = () => null, extra = '' } = {}) {
  const out = [];
  const moduleId = id(module, null);
  if (moduleId) out.push(anchorTag(moduleId));
  out.push(heading(level, module.title));
  if (module.body) out.push('', renderLinks(shiftHeadings(module.body, level), href));
  if (extra) out.push('', extra);
  for (const section of module.sections) {
    out.push('');
    const sectionId = id(module, section);
    if (sectionId) out.push(anchorTag(sectionId));
    out.push(heading(level + 1, `${KIND_LABEL[section.kind] ?? ''}${section.title}`));
    if (section.body) out.push('', renderLinks(shiftHeadings(section.body, level + 1), href));
  }
  return `${out.join('\n')}\n`;
}

/** a link's target as `{ module, section }` of `index` seen from `from`, else null */
function resolved(index, target, from) {
  const found = index.resolve(target, from);
  return found.error ? null : found;
}

/**
 * a module's anchor id inside a document of its owner
 * @param {TDocModule} module
 */
export const moduleIdOf = (module) => slugOf(module.slug);
/**
 * a section's anchor id inside a document of its owner
 * @param {TDocModule} module
 * @param {TDocSection | null} section
 */
export const sectionIdOf = (module, section) => (section ? `${moduleIdOf(module)}--${section.anchor}` : moduleIdOf(module));

/**
 * A package's `docs.md`: its name and description, a contents list, then every module of it from
 * `index` — links inside the package land on anchors in this file, links elsewhere keep their
 * address in code (where to read next). `owners` — whose modules are the package's: its name.
 * @param {{ name: string, description?: string, note?: string, owners?: string[] }} pkg
 * @param {DocIndex} index
 */
export function renderPackageDocs({ name, description = '', note = '', owners = [name] }, index) {
  const modules = owners.flatMap((owner) => index.of(owner));
  /** @param {TDocModule} from */
  const href = (from) => (/** @type {string} */ target) => {
    const found = resolved(index, target, from);
    if (!found || !owners.includes(found.module.owner)) return null;
    return `#${sectionIdOf(found.module, found.section)}`;
  };
  const out = [heading(1, name)];
  if (description) out.push('', description);
  if (note) out.push('', `> ${note}`);
  if (modules.length) {
    out.push('', heading(2, 'Contents'), '');
    for (const m of modules) out.push(`- [${m.title}](#${moduleIdOf(m)})${m.summary ? ` — ${renderLinks(m.summary, href(m))}` : ''}`);
    for (const m of modules) out.push('', renderModule(m, { level: 2, id: sectionIdOf, href: href(m) }).trimEnd());
  }
  return `${out.join('\n')}\n`;
}

/**
 * A palette's page: its title and description, then its blocks with a line on each and a link to
 * each block's own document (`docOf(block)`: the file's address relative to this page, null when
 * the block has none). `blocks` — [{ name, title, summary }] in the order to list them.
 * @param {{ title: string, description?: string, version?: string }} palette
 * @param {{ name: string, title: string, summary?: string }[]} blocks
 * @param {(block: { name: string, title: string, summary?: string }) => string | null | undefined} docOf
 */
export function renderPaletteDocs({ title, description = '', version = '' }, blocks, docOf) {
  const out = [heading(1, title)];
  if (version) out.push('', `Version ${version}.`);
  if (description) out.push('', description);
  if (blocks.length) {
    out.push('', heading(2, 'Blocks'), '', '| block | about |', '|---|---|');
    for (const b of blocks) {
      const link = docOf(b);
      out.push(`| ${link ? `[${b.name}](${link})` : `\`${b.name}\``} | ${cell(b.summary ?? '')} |`);
    }
  }
  return `${out.join('\n')}\n`;
}

/**
 * A block's own page, shipped beside it: its doc and sections (anchors by section), then its
 * settings as a table when the schema is known (`schema` — the descriptor's `settings`).
 * `href(target)` says where a `{@link}` leads — another block's page, as a relative address.
 * @param {TDocModule} module
 * @param {{ schema?: object | null, href?: (target: string) => string | null | undefined }} [options]
 */
export function renderTileDocs(module, { schema = null, href = () => null } = {}) {
  let md = renderModule(module, { level: 1, id: (m, s) => (s ? s.anchor : undefined), href });
  const table = settingsTable(schema);
  if (table) {
    const about = schema && typeof schema.description === 'string' && schema.description.trim() ? `${schema.description.trim()}\n\n` : '';
    md += `\n${anchorTag('settings')}\n${heading(2, 'Settings')}\n\n${about}${table}\n`;
  }
  return md;
}

/**
 * Where a `{@link}` of one block's page leads among the pages of a build: `#anchor` stays on the
 * page; a block of the build (`<package>/name`, or `name` within the same palette) — its page by
 * relative path (`path.posix.relative`) + `#anchor`; anything else (a package) — nowhere here.
 * @param {DocIndex} index  the build's documented tiles
 * @param {(module: TDocModule) => string} docPathOf  a tile module's page, relative to the public root
 */
export function tileDocHref(index, docPathOf) {
  return (/** @type {TDocModule} */ from) => (/** @type {string} */ target) => {
    const found = index.resolve(target, from);
    if (found.error) return null;
    const anchor = found.section ? `#${found.section.anchor}` : '';
    if (found.module === from) return anchor || null;
    const fromDir = path.posix.dirname(docPathOf(from));
    const rel = path.posix.relative(fromDir, docPathOf(found.module));
    return `${rel}${anchor}`;
  };
}

