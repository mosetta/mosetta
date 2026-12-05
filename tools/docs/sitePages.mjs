// THE DOCS SITE'S PAGES: turns code-gathered package docs (`gather.mjs`) and conceptual guides
// (`guides.mjs`) into Fumadocs-inspired Mosetta blueprint pages wrapped in `docs/docsShell`,
// complete with grouped sidebar navigation, `⌘K` search index, right-hand TOC, Prev/Next cards,
// Copy-for-LLM Markdown, syntax-highlighted code/tabs/steps/cardGrid, live tile previews, and
// click-to-zoom architecture diagrams. Pure: nothing is read from disk or sent over HTTP here.
import path from 'node:path';
import { renderLinks, sectionIdOf, settingsTable } from '../../packages/build/src/docs.mjs';
import { HERO_MOSAIC_ASSET, resolveDiagramAsset } from './assets.mjs';
import { markdownBlocks } from './markdown.mjs';

const GITHUB_REPO = 'https://github.com/mosetta/mosetta';
const GROUP_ORDER = ['Getting Started', 'Core Concepts', 'Architecture', 'Reference'];

const GUIDE_CARD_META = {
  'why-mosetta': { icon: 'layers', badge: 'Overview' },
  'how-it-works': { icon: 'cpu', badge: 'Mental Model' },
  'quick-start': { icon: 'rocket', badge: '5 min' },
  'frontend-architecture': { icon: 'code', badge: 'Infographics' },
  'server-pipeline': { icon: 'zap', badge: 'Serverless' },
  'data-and-storage': { icon: 'database', badge: 'SQLite + S3' },
  compare: { icon: 'compass', badge: 'Trade-offs' },
  'self-hosting-and-platform': { icon: 'server', badge: 'Portability' },
  'packages-and-protocol': { icon: 'book', badge: 'Protocol' },
};

/** a package's address on the site: its name without the scope (`/core`, `/ui-kit-react`) */
// The site reserves /mcp for its connector endpoint.
export const routeOf = (pkg) => pkg.name === '@mosetta/mcp' ? '/mcp-reference' : `/${pkg.name.replace(/^@[^/]+\//, '')}`;

/** its page's name: the route in lowerCamel (`uiKitReact`) */
export const pageNameOf = (pkg) => routeOf(pkg).slice(1).replace(/[^a-zA-Z0-9]+([a-zA-Z0-9])/g, (m, c) => c.toUpperCase());

/** where a module (or one of its sections) lands on its package's page */
export const anchorOf = (module, section = null) => sectionIdOf(module, section);

/** a guide's address on the site (`/why-mosetta`) */
export const guideRouteOf = (guide) => `/${guide.slug.replace(/^\/+/, '')}`;

/** a guide's page name in lowerCamel (`whyMosetta`) */
export const guidePageNameOf = (guide) => guideRouteOf(guide).slice(1).replace(/[^a-zA-Z0-9]+([a-zA-Z0-9])/g, (m, c) => c.toUpperCase());

/** the kit's inline marks taken as plain characters */
const escapeMarks = (text) => text.replace(/[\\*_[\]`]/g, '\\$&');

/** a Markdown mark and how the kit's grammar writes it */
const MARKS = [
  [/\[([^\]]+)\]\(([^)\s]+)\)/, (m) => `[${marksOf(m[1])}](${m[2]})`],
  [/(\*\*|__)(?=\S)([\s\S]*?\S)\1/, (m) => `**${marksOf(m[2])}**`],
  [/(^|[\s(])\*(?=\S)([^*]*?\S)\*(?=[\s).,;:!?]|$)/, (m) => `${escapeMarks(m[1])}*${marksOf(m[2])}*`],
  [/(^|[\s(])_(?=\S)([^_]*?\S)_(?=[\s).,;:!?]|$)/, (m) => `${escapeMarks(m[1])}*${marksOf(m[2])}*`],
];

function marksOf(text) {
  let first = null;
  for (const [re, write] of MARKS) {
    const m = re.exec(text);
    if (m && (!first || m.index < first.m.index)) first = { m, write };
  }
  if (!first) return escapeMarks(text);
  const end = first.m.index + first.m[0].length;
  return `${escapeMarks(text.slice(0, first.m.index))}${first.write(first.m)}${marksOf(text.slice(end))}`;
}

const CODE_SPAN_RE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g;

export function toInline(markdown) {
  const codes = [];
  const held = String(markdown).replace(CODE_SPAN_RE, (m, ticks, code) => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });
  return marksOf(held).replace(/\u0000(\d+)\u0000/g, (m, i) => {
    const code = codes[Number(i)];
    return code.includes('`') ? escapeMarks(code) : `\`${code}\``;
  });
}

export const plainOf = (markdown) => String(markdown)
  .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
  .replace(/`+([^`]+)`+/g, '$1')
  .replace(/(\*\*|__)(\S[\s\S]*?\S|\S)\1/g, '$2')
  .replace(/(^|\W)[*_](\S[^*_]*?\S|\S)[*_](?=\W|$)/g, '$1$2');

const headingAnchorOf = (text) => plainOf(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const trimSnippet = (text, max = 96) => {
  const clean = plainOf(text).replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

const BADGE = { howto: 'howto', example: 'example', pitfall: 'pitfall' };

/** Compute a package's repo-relative POSIX base directory (works both with real `pkg.dir` and synthetic test fixtures). */
function pkgRepoDirOf(pkg, repo = '') {
  if (pkg.dir && repo) return path.relative(repo, pkg.dir).replace(/\\/g, '/');
  return `packages/${pkg.name.replace(/^@[^/]+\//, '')}`;
}

/** Compute a module or section source file's repo-relative POSIX path for resolving relative `@diagram` links. */
function moduleRepoFileOf(pkg, module, fileName = null, repo = '') {
  const base = pkgRepoDirOf(pkg, repo);
  const picked = fileName ?? module.files?.[0] ?? '';
  if (!picked) return `${base}/src/index.ts`;
  if (module.kind === 'tile') {
    const match = module.files?.find((f) => f === picked || f.endsWith(`/${picked}`)) ?? picked;
    return `${base}/${match.replace(/\\/g, '/')}`;
  }
  return `${base}/src/${picked.replace(/\\/g, '/')}`;
}

/**
 * Collect every unique repo-relative diagram asset path referenced by the homepage hero,
 * conceptual guides, and `@doc` comments so `compose.mjs` can upload each file once via MCP.
 * @param {{ documented?: any[], guides?: any[], repo?: string }} input
 * @returns {string[]}
 */
export function collectDiagramAssets({ documented = [], guides = [], repo = '' }) {
  const assets = new Set([HERO_MOSAIC_ASSET]);
  const scan = (markdown, fromFile) => {
    for (const block of markdownBlocks(markdown || '')) {
      if (block.type !== 'diagram' || block.error) continue;
      const resolved = resolveDiagramAsset(block.src, fromFile);
      if (resolved.kind === 'repo') assets.add(resolved.repoPath);
    }
  };
  for (const g of guides) {
    scan(g.markdown, g.file || `apps/docs/guides/${g.slug}.md`);
  }
  for (const pkg of documented) {
    for (const m of pkg.modules) {
      scan(m.body, moduleRepoFileOf(pkg, m, null, repo));
      for (const s of m.sections ?? []) {
        scan(s.body, moduleRepoFileOf(pkg, m, s.file ?? null, repo));
      }
    }
  }
  return [...assets];
}

class NodeIds {
  #next = 1;
  next() {
    const id = `doc-${this.#next}`;
    this.#next += 1;
    return id;
  }
}

class PageBlocks {
  constructor(refs, imageUrlOf) {
    this.refs = refs;
    this.imageUrlOf = imageUrlOf;
    this.ids = new NodeIds();
  }

  node(reference, settings, children = [], id = this.ids.next()) {
    return { id, reference, settings, children };
  }

  heading(text, level, anchor = '', badge = 'none') {
    return this.node(this.refs.docs('anchorHeading'), { text, level: Math.max(1, Math.min(4, level)), anchor, badge });
  }

  text(text, { tone = 'default', size = 'default' } = {}) {
    return this.node(this.refs.ui('text'), { text, tone, size });
  }

  resolveTile(address) {
    if (typeof this.refs.tile === 'function') return this.refs.tile(address);
    const str = String(address ?? '');
    let slash = str.indexOf('/');
    if (str.startsWith('@')) {
      if (slash <= 1) return null;
      slash = str.indexOf('/', slash + 1);
    }
    if (slash <= 0) return null;
    const pkg = str.slice(0, slash);
    const name = str.slice(slash + 1);
    if (pkg === '@mosetta/docs') return this.refs.docs(name);
    if (pkg === '@mosetta/ui-kit-react') return this.refs.ui(name);
    return null;
  }

  resolveDiagramSrc(src, fromRepoFile) {
    const resolved = resolveDiagramAsset(src, fromRepoFile);
    return resolved.kind === 'url' ? resolved.url : this.imageUrlOf(resolved.repoPath);
  }

  renderBlock(block, level, { fromRepoFile = '', diagramBadge = 'architecture' } = {}) {
    switch (block.type) {
      case 'heading':
        return [this.heading(toInline(block.text), level + block.level)];
      case 'paragraph':
        return [this.text(toInline(block.text))];
      case 'code':
        return [this.node(this.refs.docs('code'), {
          code: block.code,
          language: block.language,
          ...(block.title ? { title: block.title } : {}),
        })];
      case 'callout':
        return [this.node(this.refs.docs('callout'), {
          tone: block.tone,
          title: block.title ? toInline(block.title) : '',
          text: toInline(block.text),
        })];
      case 'diagram':
        return [this.node(this.refs.docs('diagram'), {
          src: this.resolveDiagramSrc(block.src, fromRepoFile),
          alt: plainOf(block.alt || block.title || 'Architecture diagram'),
          title: plainOf(block.title || ''),
          caption: plainOf(block.caption || ''),
          badge: diagramBadge,
        })];
      case 'tabs':
        return [this.node(this.refs.docs('tabs'), { itemsJson: JSON.stringify(block.items ?? []) })];
      case 'steps':
        return [this.node(this.refs.docs('steps'), { itemsJson: JSON.stringify(block.items ?? []) })];
      case 'cards':
        return [this.node(this.refs.docs('cardGrid'), {
          heading: '',
          columns: Math.min(3, Math.max(1, (block.items ?? []).length)),
          itemsJson: JSON.stringify(block.items ?? []),
        })];
      case 'preview': {
        const targetRef = this.resolveTile(block.tile);
        const child = targetRef ? [this.node(targetRef, block.props ?? {}, [])] : [];
        return [this.node(this.refs.docs('liveExample'), {
          title: block.title ? toInline(block.title) : block.tile,
          caption: block.caption ? toInline(block.caption) : '',
          tileAddress: block.tile,
          targetReference: targetRef ?? '',
          initialPropsJson: JSON.stringify(block.props ?? {}, null, 2),
          code: block.code || '',
        }, child)];
      }
      case 'list':
        return [this.node(this.refs.ui('list'), { ordered: block.ordered }, block.items.map((item) => this.node(this.refs.ui('item'), { text: toInline(item) })))];
      case 'table': {
        const row = (cells) => block.head.map((c, k) => toInline(cells[k] ?? '').replace(/\|/g, '\\|')).join(' | ');
        return [this.node(this.refs.ui('table'), { text: [row(block.head), ...block.rows.map(row)].join('\n'), header: true })];
      }
      case 'quote':
        return [this.node(this.refs.ui('quote'), { cite: '' }, this.markdown(block.markdown, level, { fromRepoFile, diagramBadge }))];
      default:
        return [];
    }
  }

  markdown(markdown, level, ctx = {}) {
    const out = [];
    for (const block of markdownBlocks(markdown)) {
      out.push(...this.renderBlock(block, level, ctx));
    }
    return out;
  }
}

/** Build grouped Fumadocs sidebar + flat pagination sequence across guides and packages. */
function buildNavigation(guides, documented) {
  const byGroup = new Map();
  for (const name of GROUP_ORDER) byGroup.set(name, []);
  for (const g of guides) {
    const group = g.group || 'Guides';
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push({
      title: plainOf(g.shortTitle || g.title),
      href: guideRouteOf(g),
      group,
    });
  }
  const groups = [];
  for (const [label, items] of byGroup.entries()) {
    if (items.length) groups.push({ label, items: items.map(({ title, href }) => ({ title, href })) });
  }
  if (documented.length) {
    groups.push({
      label: 'Packages',
      items: documented.map((p) => ({
        title: p.name,
        href: routeOf(p),
        ...(p.palette ? { badge: 'palette' } : {}),
      })),
    });
  }
  const sequence = [];
  for (const group of groups) {
    for (const item of group.items) sequence.push({ title: item.title, href: item.href, group: group.label });
  }
  return { groups, sequence };
}

/** Build compact global search index for the `⌘K` modal. */
function buildSearchIndex(guides, documented) {
  const entries = [];
  for (const g of guides) {
    const route = guideRouteOf(g);
    const group = g.group || 'Guides';
    entries.push({ title: plainOf(g.title), href: route, group, snippet: trimSnippet(g.description || g.title) });
    const seen = new Set();
    for (const block of markdownBlocks(g.markdown)) {
      if (block.type !== 'heading' || block.level !== 2) continue;
      const base = headingAnchorOf(block.text) || 'section';
      let id = base;
      let n = 2;
      while (seen.has(id)) { id = `${base}-${n}`; n += 1; }
      seen.add(id);
      entries.push({ title: plainOf(block.text), href: `${route}#${id}`, group: plainOf(g.shortTitle || g.title), snippet: trimSnippet(g.description || '') });
    }
  }
  for (const p of documented) {
    const route = routeOf(p);
    entries.push({ title: p.name, href: route, group: 'Packages', snippet: trimSnippet(p.description || '') });
    for (const m of p.modules) {
      entries.push({
        title: plainOf(m.title),
        href: `${route}#${anchorOf(m)}`,
        group: p.name,
        snippet: trimSnippet(m.summary || m.address || ''),
      });
    }
  }
  return entries;
}

/** Assemble clean Markdown source for a package page ("Copy page for LLM"). */
function packageMarkdownSource(pkg, hrefOf) {
  const lines = [`# ${pkg.name}`];
  if (pkg.description) lines.push('', pkg.description);
  for (const m of pkg.modules) {
    const href = (target) => hrefOf(target, m, pkg);
    lines.push('', `## ${m.title}`, '', `\`${m.address}\``);
    if (m.body) lines.push('', renderLinks(m.body, href).trim());
    for (const s of m.sections) {
      lines.push('', `### ${s.title}`);
      if (s.body) lines.push('', renderLinks(s.body, href).trim());
    }
  }
  return lines.join('\n').trim();
}

/**
 * @typedef {{ id: string, reference: string, settings?: Record<string, unknown>, children: TNode[] }} TNode
 * @typedef {{ name: string, description: string, palette: { title?: string } | null,
 *   owners: string[], modules: any[], dir?: string }} TDocPackage
 * @typedef {{ ui: (name: string) => string, docs: (name: string) => string, tile?: (address: string) => string | null }} TReferences
 * @typedef {{ name: string, route: string, meta: { title: string, description: string }, layout: TNode }} TDocPage
 * @param {{ documented: TDocPackage[], index: any, refs: TReferences,
 *   guides?: { slug: string, title: string, shortTitle?: string, group?: string, description?: string, file?: string, markdown: string }[],
 *   schemaOf?: (module: any) => unknown, generated?: string,
 *   imageUrlOf?: (repoPath: string) => string, repo?: string }} input
 * @returns {TDocPage[]}
 */
export function docsSitePages({
  documented,
  index,
  refs,
  guides = [],
  schemaOf = () => null,
  generated = '',
  imageUrlOf = (repoPath) => `/${repoPath}`,
  repo = '',
}) {
  const ownerPackage = new Map();
  for (const p of documented) for (const owner of p.owners) ownerPackage.set(owner, p);

  const hrefOf = (target, module, page) => {
    const found = index.resolve(target, module);
    if (found.error) return null;
    const pkg = ownerPackage.get(found.module.owner);
    if (!pkg) return null;
    return `${pkg === page ? '' : routeOf(pkg)}#${anchorOf(found.module, found.section)}`;
  };

  const { groups, sequence } = buildNavigation(guides, documented);
  const sidebarJson = JSON.stringify(groups);
  const searchJson = JSON.stringify(buildSearchIndex(guides, documented));

  const pagerFor = (route) => {
    const idx = sequence.findIndex((item) => item.href === route);
    return {
      prevJson: idx > 0 ? JSON.stringify(sequence[idx - 1]) : '',
      nextJson: idx >= 0 && idx + 1 < sequence.length ? JSON.stringify(sequence[idx + 1]) : '',
    };
  };

  const shellOf = (b, { layoutMode = 'doc', activePath, sectionLabel = '', githubUrl = GITHUB_REPO, toc = [], markdownSource = '' }, children) => {
    const { prevJson, nextJson } = layoutMode === 'doc' ? pagerFor(activePath) : { prevJson: '', nextJson: '' };
    return b.node(refs.docs('docsShell'), {
      layoutMode,
      activePath,
      sectionLabel,
      githubUrl,
      sidebarJson,
      tocJson: JSON.stringify(toc),
      searchJson,
      prevJson,
      nextJson,
      markdownSource,
    }, children, 'doc-layout');
  };

  const packagePage = (pkg) => {
    const b = new PageBlocks(refs, imageUrlOf);
    const taken = new Set();
    const anchor = (id) => {
      if (taken.has(id)) throw new Error(`${pkg.name}: two parts of its page land on #${id}`);
      taken.add(id);
      return id;
    };
    const toc = [];
    const content = [b.heading(toInline(pkg.name), 1)];
    if (pkg.description) content.push(b.text(toInline(pkg.description), { tone: 'muted', size: 'lg' }));
    if (pkg.palette) {
      content.push(b.text(`Its tile palette is **${escapeMarks(pkg.name)}**${pkg.palette.title ? ` (${escapeMarks(pkg.palette.title)})` : ''}: a block's address is \`${pkg.name}/<block>\`.`));
    }
    for (const module of pkg.modules) {
      const href = (target) => hrefOf(target, module, pkg);
      const modAnchor = anchor(anchorOf(module));
      toc.push({ title: plainOf(module.title), anchor: modAnchor, level: 2 });
      const where = (module.files ?? []).map((f) => `\`${module.kind === 'tile' ? f : `src/${f}`}\``).join(', ');
      content.push(
        b.heading(toInline(module.title), 2, modAnchor),
        b.text(`\`${module.address}\`${where ? ` — ${where}` : ''}`, { tone: 'muted', size: 'sm' }),
        ...b.markdown(renderLinks(module.body ?? '', href), 2, {
          fromRepoFile: moduleRepoFileOf(pkg, module, null, repo),
          diagramBadge: module.address,
        }),
      );
      for (const section of module.sections) {
        const secAnchor = anchor(anchorOf(module, section));
        toc.push({ title: plainOf(section.title), anchor: secAnchor, level: 3 });
        content.push(
          b.heading(toInline(section.title), 3, secAnchor, BADGE[section.kind] ?? 'none'),
          ...b.markdown(renderLinks(section.body ?? '', href), 3, {
            fromRepoFile: moduleRepoFileOf(pkg, module, section.file ?? null, repo),
            diagramBadge: module.address,
          }),
        );
      }
      const table = module.kind === 'tile' ? settingsTable(schemaOf(module)) : '';
      if (table) {
        const setAnchor = anchor(`${anchorOf(module)}--settings`);
        toc.push({ title: 'Settings', anchor: setAnchor, level: 3 });
        content.push(b.heading('Settings', 3, setAnchor), ...b.markdown(table, 3));
      }
    }
    const route = routeOf(pkg);
    return {
      name: pageNameOf(pkg),
      route,
      meta: { title: `${pkg.name} — mosetta documentation`, description: plainOf(pkg.description || `What ${pkg.name} says about itself, from the doc comments in its code.`) },
      layout: shellOf(b, {
        layoutMode: 'doc',
        activePath: route,
        sectionLabel: pkg.palette ? `Tile Palette · ${pkg.name}` : 'Package Reference',
        githubUrl: `${GITHUB_REPO}/tree/main/${pkgRepoDirOf(pkg, repo)}`,
        toc,
        markdownSource: packageMarkdownSource(pkg, hrefOf),
      }, content),
    };
  };

  const guidePage = (guide) => {
    const b = new PageBlocks(refs, imageUrlOf);
    const seen = new Set();
    const toc = [];
    const content = [];
    const fromRepoFile = guide.file || `apps/docs/guides/${guide.slug}.md`;
    const uniqueAnchor = (text) => {
      const base = headingAnchorOf(text) || 'section';
      let id = base;
      let n = 2;
      while (seen.has(id)) { id = `${base}-${n}`; n += 1; }
      seen.add(id);
      return id;
    };
    for (const block of markdownBlocks(guide.markdown)) {
      if (block.type === 'heading') {
        let anchor = '';
        if (block.level === 2 || block.level === 3) {
          anchor = uniqueAnchor(block.text);
          toc.push({ title: plainOf(block.text), anchor, level: block.level });
        }
        content.push(b.heading(toInline(block.text), block.level, anchor));
      } else {
        content.push(...b.renderBlock(block, 0, { fromRepoFile, diagramBadge: guide.group || 'Guide' }));
      }
    }
    if (!content.some((n) => n.reference === refs.docs('anchorHeading') && n.settings?.level === 1)) {
      content.unshift(b.heading(toInline(guide.title), 1));
    }
    const route = guideRouteOf(guide);
    return {
      name: guidePageNameOf(guide),
      route,
      meta: { title: `${plainOf(guide.title)} — mosetta documentation`, description: plainOf(guide.description || guide.title) },
      layout: shellOf(b, {
        layoutMode: 'doc',
        activePath: route,
        sectionLabel: guide.group || 'Guides',
        githubUrl: `${GITHUB_REPO}/blob/main/${fromRepoFile}`,
        toc,
        markdownSource: `# ${guide.title}\n\n${guide.markdown}`.trim(),
      }, content),
    };
  };

  const homePage = () => {
    const b = new PageBlocks(refs, imageUrlOf);
    const starterGuides = guides.filter((g) => g.group !== 'Architecture');
    const archGuides = guides.filter((g) => g.group === 'Architecture');
    const guideCard = (g) => {
      const meta = GUIDE_CARD_META[g.slug] ?? { icon: 'book' };
      return {
        title: plainOf(g.shortTitle || g.title),
        href: guideRouteOf(g),
        icon: meta.icon,
        description: plainOf(g.description || ''),
        ...(meta.badge ? { badge: meta.badge } : {}),
      };
    };
    const pkgCards = documented.map((p) => ({
      title: p.name,
      href: routeOf(p),
      icon: p.palette ? 'layers' : 'code',
      description: plainOf(p.description || ''),
      badge: p.palette ? (p.palette.title || p.name) : `${p.modules.length} mod`,
    }));

    const demoTileRef = b.resolveTile('@mosetta/docs/demoMosaic');
    const demoProps = {
      title: 'One Page · Two Independent Tile Hosts',
      hostAUrl: 'https://cdn.acme.dev/projects/acme/',
      hostBUrl: 'https://tiles.billing.internal/v2/',
      showReferences: true,
    };
    const demoChildren = demoTileRef ? [b.node(demoTileRef, demoProps, [])] : [];

    const content = [
      b.node(refs.docs('homeHero'), {
        badge: 'Open Protocol · React + SQLite + V8 Isolates',
        title: 'Build websites as a living mosaic',
        subtitle: 'Autonomous, versioned tiles with React UI, typed Zod settings, isolated SQLite databases, and visual editing — portable across local Node.js, self-hosted VPS, and Mosetta Cloud.',
        primaryLabel: 'Quick Start →',
        primaryHref: guides.some((g) => g.slug === 'quick-start') ? '/quick-start' : (documented[0] ? routeOf(documented[0]) : '/'),
        secondaryLabel: 'Architecture',
        secondaryHref: guides.some((g) => g.slug === 'frontend-architecture') ? '/frontend-architecture' : (guides[0] ? guideRouteOf(guides[0]) : '/'),
        command: 'npm create mosetta@latest my-site',
        imageSrc: imageUrlOf(HERO_MOSAIC_ASSET),
        imageAlt: 'Mosetta modular tile mosaic architecture',
      }),
      ...(starterGuides.length ? [b.node(refs.docs('cardGrid'), {
        heading: 'Start Here & Core Concepts',
        columns: 3,
        itemsJson: JSON.stringify(starterGuides.map(guideCard)),
      })] : []),
      ...(archGuides.length ? [b.node(refs.docs('cardGrid'), {
        heading: 'Architecture & Deep Dive',
        columns: Math.min(3, archGuides.length),
        itemsJson: JSON.stringify(archGuides.map(guideCard)),
      })] : []),
      ...(demoTileRef ? [b.node(refs.docs('liveExample'), {
        title: 'Try a Live Mosetta Tile',
        caption: 'Not a screenshot or iframe — click tiles below or switch to Live Props to mutate this tile in real time.',
        tileAddress: '@mosetta/docs/demoMosaic',
        targetReference: demoTileRef,
        initialPropsJson: JSON.stringify(demoProps, null, 2),
        code: '// Every Mosetta page is a versioned JSON tree of tile references\nexport default defineComponentSide({\n  Component() {\n    const settings = useSettings();\n    return <MosaicInteractive {...settings} />;\n  },\n});',
      }, demoChildren)] : []),
      ...(pkgCards.length ? [b.node(refs.docs('cardGrid'), {
        heading: 'Packages & Tile Palettes',
        columns: 3,
        itemsJson: JSON.stringify(pkgCards),
      })] : []),
      ...(generated ? [b.text(toInline(generated), { tone: 'muted', size: 'sm' })] : []),
    ];

    return {
      name: 'home',
      route: '/',
      meta: {
        title: 'mosetta documentation',
        description: 'Open protocol for modular websites built from autonomous React + SQLite tiles.',
      },
      layout: shellOf(b, {
        layoutMode: 'home',
        activePath: '/',
        githubUrl: GITHUB_REPO,
      }, content),
    };
  };

  return [homePage(), ...guides.map(guidePage), ...documented.map(packagePage)];
}
