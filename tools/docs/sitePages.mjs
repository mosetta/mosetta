// THE DOCS SITE'S PAGES: the documentation gathered from the code (gather.mjs) laid out as pages of
// blocks — a page for each documented package, a home page listing them — for the composer
// (compose.mjs) to put on the platform's site `docs`. Pure: the blocks are references the caller
// names, nothing is read or sent here.
//
// Prose goes into the tile kit's blocks (heading, text, list, table, quote); a heading a link lands
// on and a code sample are the site palette's own (`docs`: anchorHeading, code). A `{@link}` becomes
// `#anchor` on its own page and `/<package>#anchor` across pages; inline marks are rewritten into
// the kit's inline grammar, whatever it would misread escaped.
import { renderLinks, sectionIdOf, settingsTable } from '../../packages/build/src/docs.mjs';
import { markdownBlocks } from './markdown.mjs';

/**
 * @typedef {{ id: string, reference: string, settings?: Record<string, unknown>, children: TNode[] }} TNode
 * @typedef {{ name: string, description: string, palette: { brand?: string, title?: string } | null,
 *   owners: string[], modules: any[] }} TDocPackage
 * @typedef {{ ui: (name: string) => string, docs: (name: string) => string }} TReferences
 * @typedef {{ name: string, route: string, meta: { title: string, description: string }, layout: TNode }} TDocPage
 */

/** a package's address on the site: its name without the scope (`/core`, `/ui-kit-react`) */
export const routeOf = (pkg) => `/${pkg.name.replace(/^@[^/]+\//, '')}`;

/** its page's name: the route in lowerCamel (`uiKitReact`) */
export const pageNameOf = (pkg) => routeOf(pkg).slice(1).replace(/[^a-zA-Z0-9]+([a-zA-Z0-9])/g, (m, c) => c.toUpperCase());

/** where a module (or one of its sections) lands on its package's page */
export const anchorOf = (module, section = null) => sectionIdOf(module, section);

/** the kit's inline marks taken as plain characters */
const escapeMarks = (text) => text.replace(/[\\*_[\]`]/g, '\\$&');

/** a Markdown mark and how the kit's grammar writes it */
const MARKS = [
  [/\[([^\]]+)\]\(([^)\s]+)\)/, (m) => `[${marksOf(m[1])}](${m[2]})`],
  [/(\*\*|__)(?=\S)([\s\S]*?\S)\1/, (m) => `**${marksOf(m[2])}**`],
  [/(^|[\s(])\*(?=\S)([^*]*?\S)\*(?=[\s).,;:!?]|$)/, (m) => `${escapeMarks(m[1])}*${marksOf(m[2])}*`],
  [/(^|[\s(])_(?=\S)([^_]*?\S)_(?=[\s).,;:!?]|$)/, (m) => `${escapeMarks(m[1])}*${marksOf(m[2])}*`],
];

/** text without code spans: its marks rewritten, every other mark character escaped */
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

/**
 * Markdown's inline marks in the tile kit's inline grammar (**bold**, *italic*, `code`,
 * [words](href)): code spans kept (one with a backtick inside becomes plain characters), emphasis
 * as Markdown reads it, and a `*`, `_`, `[` or backtick Markdown would show as itself escaped —
 * the kit reads a lone `_` in snake_case as the start of italics.
 * @param {string} markdown
 */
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

/** inline marks dropped: the words a plain-text setting (a link's) shows */
export const plainOf = (markdown) => String(markdown)
  .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
  .replace(/`+([^`]+)`+/g, '$1')
  .replace(/(\*\*|__)(\S[\s\S]*?\S|\S)\1/g, '$2')
  .replace(/(^|\W)[*_](\S[^*_]*?\S|\S)[*_](?=\W|$)/g, '$1$2');

/** the badge a section's heading carries: its kind, a topic none */
const BADGE = { howto: 'howto', example: 'example', pitfall: 'pitfall' };

/** a page's node ids: `doc-<n>`, apart from the site frame's own */
class NodeIds {
  #next = 1;
  next() {
    const id = `doc-${this.#next}`;
    this.#next += 1;
    return id;
  }
}

/** the blocks of one page: references from the caller, ids from the page's counter */
class PageBlocks {
  /** @param {TReferences} refs */
  constructor(refs) {
    this.refs = refs;
    this.ids = new NodeIds();
  }

  /** @returns {TNode} */
  node(reference, settings, children = [], id = this.ids.next()) {
    return { id, reference, settings, children };
  }

  heading(text, level, anchor = '', badge = 'none') {
    return this.node(this.refs.docs('anchorHeading'), { text, level: Math.max(1, Math.min(4, level)), anchor, badge });
  }

  text(text, { tone = 'default', size = 'default' } = {}) {
    return this.node(this.refs.ui('text'), { text, tone, size });
  }

  link(text, href, styles, currentWhen = 'exact') {
    return this.node(this.refs.ui('link'), { text, href, newTab: false, currentWhen, ...(styles ? { styles } : {}) });
  }

  stack(children, { gap = 'md', styles } = {}) {
    return this.node(this.refs.ui('stack'), { direction: 'vertical', gap, align: 'stretch', ...(styles ? { styles } : {}) }, children);
  }

  /** resolve a `<palette>/<tile>` address to a block reference on the docs site */
  resolveTile(address) {
    if (typeof this.refs.tile === 'function') return this.refs.tile(address);
    const slash = String(address).indexOf('/');
    if (slash <= 0) return null;
    const brand = address.slice(0, slash);
    const name = address.slice(slash + 1);
    if (brand === 'docs') return this.refs.docs(name);
    if (brand === 'mosetta-ui') return this.refs.ui(name);
    return null;
  }

  /** convert a single parsed markdown block into one or more Mosetta blueprint nodes */
  renderBlock(block, level, anchor = '') {
    switch (block.type) {
      case 'heading': return [this.heading(toInline(block.text), level + block.level, anchor)];
      case 'paragraph': return [this.text(toInline(block.text))];
      case 'code': return [this.node(this.refs.docs('code'), { code: block.code, language: block.language })];
      case 'callout': return [this.node(this.refs.docs('callout'), {
        tone: block.tone,
        title: block.title ? toInline(block.title) : '',
        text: toInline(block.text),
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
      case 'quote': return [this.node(this.refs.ui('quote'), { cite: '' }, this.markdown(block.markdown, level))];
      default: return []; // a rule, an explicit anchor: the blocks have their own
    }
  }

  /**
   * Markdown as blocks; its own headings go under `level` (the heading it sits under)
   * @returns {TNode[]}
   */
  markdown(markdown, level) {
    const out = [];
    for (const block of markdownBlocks(markdown)) {
      out.push(...this.renderBlock(block, level));
    }
    return out;
  }
}

const NAV_LINK = {
  root: {
    base: { color: 'var(--theme-muted-text)', textDecoration: 'none', padding: '2px 0' },
    hover: { color: 'var(--theme-accent)' },
    current: { color: 'var(--theme-accent)', fontWeight: '600' },
  },
};
const NAV_MODULE = {
  root: {
    base: { color: 'var(--theme-muted-text)', textDecoration: 'none', fontSize: '0.8125rem', padding: '1px 0 1px 12px' },
    hover: { color: 'var(--theme-accent)' },
  },
};

/** a guide's address on the site (`/why-mosetta`) */
export const guideRouteOf = (guide) => `/${guide.slug.replace(/^\/+/, '')}`;

/** a guide's page name in lowerCamel (`whyMosetta`) */
export const guidePageNameOf = (guide) => guideRouteOf(guide).slice(1).replace(/[^a-zA-Z0-9]+([a-zA-Z0-9])/g, (m, c) => c.toUpperCase());

/** a slug anchor for a Markdown heading inside a conceptual guide */
const headingAnchorOf = (text) => plainOf(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * The docs site's pages out of the gathered documentation: `home`, optional conceptual `guides`,
 * and a page per documented package. `schemaOf(module)` — a tile's settings schema (its page gets
 * a Settings table), null where none is known; `generated` — what the home page says the pages
 * come from.
 * @param {{ documented: TDocPackage[], index: any, refs: TReferences,
 *   guides?: { slug: string, title: string, description?: string, markdown: string }[],
 *   schemaOf?: (module: any) => unknown, generated?: string }} input
 * @returns {TDocPage[]}
 */
export function docsSitePages({ documented, index, refs, guides = [], schemaOf = () => null, generated = '' }) {
  const ownerPackage = new Map();
  for (const p of documented) for (const owner of p.owners) ownerPackage.set(owner, p);

  /** where a `{@link}` from `module` (on `page`'s package) leads on the site, null when nowhere */
  const hrefOf = (target, module, page) => {
    const found = index.resolve(target, module);
    if (found.error) return null;
    const pkg = ownerPackage.get(found.module.owner);
    if (!pkg) return null;
    return `${pkg === page ? '' : routeOf(pkg)}#${anchorOf(found.module, found.section)}`;
  };

  /** extract H2 sections of a guide so the sidebar links straight to them when that guide is open */
  const guideSectionsOf = (guide) => {
    const out = [];
    const seen = new Set();
    for (const block of markdownBlocks(guide.markdown)) {
      if (block.type !== 'heading' || block.level !== 2) continue;
      const base = headingAnchorOf(block.text) || 'section';
      let id = base;
      let n = 2;
      while (seen.has(id)) { id = `${base}-${n}`; n += 1; }
      seen.add(id);
      out.push({ title: plainOf(block.text), anchor: id });
    }
    return out;
  };

  /** the column every page shows on the left: home, optional guides, the packages, the open one's sub-items */
  // on a phone the column stands above the page: the top links wrap in rows, nested links stay out
  const navOf = (b, open) => {
    const items = [b.link('mosetta docs', '/', { root: { base: { color: 'var(--theme-text)', textDecoration: 'none', fontWeight: '700', fontSize: '1rem', margin: '0 0 8px 0' }, mobile: { width: '100%', margin: '0' } } })];
    for (const g of guides) {
      items.push(b.link(plainOf(g.title), guideRouteOf(g), NAV_LINK));
      if (g === open) {
        const sections = guideSectionsOf(g);
        if (sections.length) {
          items.push(b.stack(sections.map((sec) => b.link(sec.title, `#${sec.anchor}`, NAV_MODULE, 'never')), { gap: 'none', styles: { root: { mobile: { display: 'none' } } } }));
        }
      }
    }
    for (const p of documented) {
      items.push(b.link(p.name, routeOf(p), NAV_LINK));
      if (p === open) {
        items.push(b.stack(p.modules.map((m) => b.link(plainOf(m.title), `#${anchorOf(m)}`, NAV_MODULE, 'never')), { gap: 'none', styles: { root: { mobile: { display: 'none' } } } }));
      }
    }
    return b.stack(items, { gap: 'sm', styles: { root: { base: { fontSize: '0.875rem' }, mobile: { flexDirection: 'row', flexWrap: 'wrap', gap: '4px 16px', margin: '0 0 32px 0' } } } });
  };

  const layoutOf = (b, open, content) => b.node(refs.ui('columns'), {
    template: '15rem minmax(0, 1fr)',
    gap: '3rem',
    align: 'start',
    stackOnMobile: true,
    // on a phone the kit stacks columns on a `1fr` track, which grows to the widest line of code;
    // a plain block keeps the page as wide as the screen and lets the code scroll
    styles: { root: { base: { maxWidth: '76rem', margin: '0 auto', padding: '40px 24px 96px' }, mobile: { display: 'block', padding: '24px 16px 64px' } } },
  }, [navOf(b, open), b.stack(content, { gap: 'md' })], 'doc-layout');

  const packagePage = (pkg) => {
    const b = new PageBlocks(refs);
    const taken = new Set();
    const anchor = (id) => {
      if (taken.has(id)) throw new Error(`${pkg.name}: two parts of its page land on #${id}`);
      taken.add(id);
      return id;
    };
    const content = [b.heading(toInline(pkg.name), 1)];
    if (pkg.description) content.push(b.text(toInline(pkg.description), { tone: 'muted', size: 'lg' }));
    if (pkg.palette?.brand) {
      content.push(b.text(`Its tile palette is **${escapeMarks(pkg.palette.brand)}**${pkg.palette.title ? ` (${escapeMarks(pkg.palette.title)})` : ''}: a block's address is \`${pkg.palette.brand}/<block>\`.`));
    }
    for (const module of pkg.modules) {
      const href = (target) => hrefOf(target, module, pkg);
      const where = (module.files ?? []).map((f) => `\`${module.kind === 'tile' ? f : `src/${f}`}\``).join(', ');
      content.push(
        b.heading(toInline(module.title), 2, anchor(anchorOf(module))),
        b.text(`\`${module.address}\`${where ? ` — ${where}` : ''}`, { tone: 'muted', size: 'sm' }),
        ...b.markdown(renderLinks(module.body ?? '', href), 2),
      );
      for (const section of module.sections) {
        content.push(
          b.heading(toInline(section.title), 3, anchor(anchorOf(module, section)), BADGE[section.kind] ?? 'none'),
          ...b.markdown(renderLinks(section.body ?? '', href), 3),
        );
      }
      const table = module.kind === 'tile' ? settingsTable(schemaOf(module)) : '';
      if (table) content.push(b.heading('Settings', 3, anchor(`${anchorOf(module)}--settings`)), ...b.markdown(table, 3));
    }
    return {
      name: pageNameOf(pkg),
      route: routeOf(pkg),
      meta: { title: `${pkg.name} — mosetta documentation`, description: plainOf(pkg.description || `What ${pkg.name} says about itself, from the doc comments in its code.`) },
      layout: layoutOf(b, pkg, content),
    };
  };

  const guidePage = (guide) => {
    const b = new PageBlocks(refs);
    const seen = new Set();
    const content = [];
    for (const block of markdownBlocks(guide.markdown)) {
      if (block.type === 'heading') {
        let anchor = '';
        if (block.level === 2) {
          const base = headingAnchorOf(block.text) || 'section';
          anchor = base;
          let n = 2;
          while (seen.has(anchor)) { anchor = `${base}-${n}`; n += 1; }
          seen.add(anchor);
        }
        content.push(b.heading(toInline(block.text), block.level, anchor));
      } else {
        content.push(...b.renderBlock(block, 0));
      }
    }
    if (!content.some((n) => n.reference === refs.docs('anchorHeading') && n.settings?.level === 1)) {
      content.unshift(b.heading(toInline(guide.title), 1));
    }
    return {
      name: guidePageNameOf(guide),
      route: guideRouteOf(guide),
      meta: { title: `${plainOf(guide.title)} — mosetta documentation`, description: plainOf(guide.description || guide.title) },
      layout: layoutOf(b, guide, content),
    };
  };

  const homePage = () => {
    const b = new PageBlocks(refs);
    const rows = documented.map((p) => `[${escapeMarks(p.name)}](${routeOf(p)}) | ${toInline(p.description).replace(/\|/g, '\\|')} | ${p.modules.length}`);
    const guideBlocks = guides.length ? [
      b.heading('Start here', 2, 'start-here'),
      b.node(refs.ui('table'), {
        text: ['Guide | What you will learn', ...guides.map((g) => `[${escapeMarks(plainOf(g.title))}](${guideRouteOf(g)}) | ${toInline(g.description || '').replace(/\|/g, '\\|')}`)].join('\n'),
        header: true,
      }),
      b.heading('Package reference', 2, 'package-reference'),
    ] : [];
    const content = [
      b.heading('mosetta documentation', 1),
      b.text('What the framework\'s packages and tile palettes say about themselves — written in their code, next to what it describes, and gathered from there.', { tone: 'muted', size: 'lg' }),
      ...guideBlocks,
      b.node(refs.ui('table'), { text: ['Package | What it is | Modules', ...rows].join('\n'), header: true }),
      b.heading('How to read it', 2, 'how-to-read-it'),
      b.text('A package\'s page has its modules, and under each module its topics, how-tos, examples and pitfalls. A block of a tile palette is a module too: its page says what it shows, how to use it and the settings it keeps.'),
      b.text('A module has an address: `@mosetta/core/routing` for a module of a package (the package and the module\'s path in its sources), `mosetta-ui/heading` for a block of a tile palette (the palette and the block). The documentation links by these addresses, and an assistant asks for a block\'s page by them.'),
      ...(generated ? [b.text(toInline(generated), { tone: 'muted', size: 'sm' })] : []),
    ];
    return {
      name: 'home',
      route: '/',
      meta: { title: 'mosetta documentation', description: 'What the framework\'s packages and tile palettes say about themselves, from the doc comments in their code.' },
      layout: layoutOf(b, null, content),
    };
  };

  return [homePage(), ...guides.map(guidePage), ...documented.map(packagePage)];
}
