#!/usr/bin/env node
// THE DOCS TOOL: the documentation that lives in the code's doc comments (@mosetta/build/docs),
// gathered over the repository's public packages and their tile palettes.
//
//   node tools/docs/docs.mjs check            every link leads somewhere, no internal notes leak:
//                                             exit 1 with file:line otherwise (part of `pnpm run check`)
//   node tools/docs/docs.mjs emit [--only @mosetta/core]
//                                             a `docs.md` in every documented package's folder —
//                                             run before `pnpm -r publish`; the files are not committed
//   node tools/docs/docs.mjs site [--out build/docs]
//                                             one document of everything: mosetta.md and index.html
//                                             (navigation, anchors across packages)
//   node tools/docs/docs.mjs export [--out build/reference]   portable JSON plus its diagram images
//   node tools/docs/docs.mjs list             what is documented, by package
//
// A tile palette's blocks are documented the same way; here they are listed under their package,
// and the build ships each block's own page beside the block (its descriptor's `doc`).
import fs from 'node:fs';
import path from 'node:path';
import { renderLinks, renderModule, renderPackageDocs, sectionIdOf, slugOf } from '../../packages/build/src/docs.mjs';
import { resolveDiagramAsset } from './assets.mjs';
import { gatherDocs } from './gather.mjs';
import { exportReference } from './export.mjs';
import { inline, markdownBlocks, markdownToHtml } from './markdown.mjs';

const args = process.argv.slice(2);
const command = args[0] ?? 'check';
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};

const { repo, all, index, knownTiles, documented } = gatherDocs();
const rel = (p) => path.relative(repo, p);

const NOTE = 'Generated from the doc comments in this package\'s sources (`pnpm docs`) — to change it, change the comments.';
const images = new Set();
function validateDirectives(markdown, location, fromRepoFile, problems) {
  for (const block of markdownBlocks(markdown)) {
    if (block.type === 'preview') {
      if (block.error) problems.push(`${location}: ${block.error}`);
      else if (!knownTiles.has(block.tile)) {
        problems.push(`${location}: @preview references unknown tile "${block.tile}"`);
      }
    } else if (block.type === 'diagram') {
      if (block.error) {
        problems.push(`${location}: ${block.error}`);
      } else {
        const resolved = resolveDiagramAsset(block.src, fromRepoFile);
        if (resolved.kind === 'repo') images.add(resolved.repoPath);
        if (resolved.kind === 'repo' && !fs.existsSync(path.join(repo, resolved.repoPath))) {
          problems.push(`${location}: diagram image not found at "${resolved.repoPath}"`);
        }
      }
    } else if ((block.type === 'callout' || block.type === 'tabs' || block.type === 'steps' || block.type === 'cards') && block.error) {
      problems.push(`${location}: ${block.error}`);
    }
  }
}

function check() {
  const problems = index.problems();
  const where = (p) => {
    const pkg = all.find((q) => q.owners.includes(p.address.slice(0, p.address.lastIndexOf('/'))) || q.modules.some((m) => m.address === p.address));
    const module = pkg?.modules.find((m) => m.address === p.address);
    const file = p.file && module ? (module.kind === 'tile' ? module.files.find((f) => f.endsWith(`/${p.file}`)) ?? p.file : path.join('src', p.file)) : p.file;
    return `${pkg ? rel(path.join(pkg.dir, file ?? '')) : p.address}${p.line ? `:${p.line}` : ''}`;
  };
  const extraProblems = [];
  for (const p of documented) {
    for (const m of p.modules) {
      const modFile = m.files?.[0] ? rel(path.join(p.dir, m.kind === 'tile' ? m.files[0] : path.join('src', m.files[0]))) : m.address;
      validateDirectives(m.body ?? '', `${modFile}${m.line ? `:${m.line}` : ''}`, modFile, extraProblems);
      for (const s of m.sections) {
        const secFile = s.file ? rel(path.join(p.dir, m.kind === 'tile' ? (m.files.find((f) => f.endsWith(`/${s.file}`)) ?? s.file) : path.join('src', s.file))) : modFile;
        validateDirectives(s.body ?? '', `${secFile}${s.line ? `:${s.line}` : ''}`, secFile, extraProblems);
      }
    }
  }
  for (const p of problems) console.error(`${where(p)}: ${p.message}`);
  for (const msg of extraProblems) console.error(msg);
  const totalProblems = problems.length + extraProblems.length;
  const modules = documented.reduce((n, p) => n + p.modules.length, 0);
  const sections = documented.reduce((n, p) => n + p.modules.reduce((k, m) => k + m.sections.length, 0), 0);
  console.log(`docs: ${modules} documented module(s) with ${sections} section(s) in ${documented.length} package(s); ${totalProblems} problem(s)`);
  if (totalProblems) process.exit(1);
}

function list() {
  for (const p of documented) {
    console.log(`${p.name}${p.palette ? ` (palette${p.palette.title ? ` ${p.palette.title}` : ''})` : ''}`);
    for (const m of p.modules) console.log(`  ${m.address}${m.sections.length ? ` — ${m.sections.map((s) => `#${s.anchor}`).join(' ')}` : ''}`);
  }
}

function emit() {
  const only = opt('--only', null);
  let written = 0;
  for (const p of documented) {
    if (!p.dir.startsWith(path.join(repo, 'packages') + path.sep) || (only && p.name !== only)) continue;
    const file = path.join(p.dir, 'docs.md');
    fs.writeFileSync(file, renderPackageDocs({ name: p.name, description: p.description, note: NOTE, owners: p.owners }, index));
    console.log(`${rel(file)} — ${p.modules.length} module(s)`);
    written += 1;
  }
  if (!written) console.log(only ? `${only} documents nothing` : 'nothing is documented yet');
}

/** the id of a module or a section in the one document of everything */
const siteId = (module, section) => `${slugOf(module.owner)}--${sectionIdOf(module, section)}`;

/** one Markdown document of every package's documentation, anchors across all of it */
function siteMarkdown() {
  const href = (target, from) => {
    const found = index.resolve(target, from);
    return found.error ? null : `#${siteId(found.module, found.section)}`;
  };
  const out = ['# mosetta documentation', '', `What the framework's packages and tile palettes say about themselves, from the doc comments in their code. Generated ${new Date().toISOString().slice(0, 10)}.`, '', '## Contents', ''];
  for (const p of documented) {
    out.push(`- [${p.name}](#${slugOf(p.name)})${p.description ? ` — ${p.description}` : ''}`);
    for (const m of p.modules) out.push(`  - [${m.title}](#${siteId(m, null)})${m.summary ? ` — ${renderLinks(m.summary, (t) => href(t, m))}` : ''}`);
  }
  for (const p of documented) {
    out.push('', `<a id="${slugOf(p.name)}" name="${slugOf(p.name)}"></a>`, `## ${p.name}`);
    if (p.description) out.push('', p.description);
    if (p.palette) out.push('', `Its tile palette is **${p.name}**${p.palette.title ? ` (${p.palette.title})` : ''}: a block's address is \`${p.name}/<block>\`.`);
    for (const m of p.modules) out.push('', renderModule(m, { level: 3, id: siteId, href: (t) => href(t, m) }).trimEnd());
  }
  return `${out.join('\n')}\n`;
}

/** the same as a page: navigation by package, module and section; the kinds of sections marked */
function siteHtml(markdown) {
  const body = markdownToHtml(markdown)
    .replace(/<h4 id="([^"]+)">(How to|Example|Pitfall): /g, (m, id, kind) => `<h4 id="${id}"><span class="kind kind-${kind.toLowerCase().replace(/\s/g, '')}">${kind}</span> `);
  const nav = documented.map((p) => `<li><a href="#${slugOf(p.name)}">${p.name}</a><ul>${p.modules.map((m) => `<li><a href="#${siteId(m, null)}">${inline(m.title)}</a>${m.sections.length ? `<ul>${m.sections.map((s) => `<li class="s-${s.kind}"><a href="#${siteId(m, s)}">${inline(s.title)}</a></li>`).join('')}</ul>` : ''}</li>`).join('')}</ul></li>`).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>mosetta documentation</title>
<style>
:root { --bg: #fff; --fg: #1d1d1f; --muted: #6b6b72; --line: #e6e6ea; --code: #f4f4f6; --accent: #3b5bdb; --howto: #1c7c54; --example: #7048e8; --pitfall: #c92a2a; }
@media (prefers-color-scheme: dark) { :root { --bg: #141416; --fg: #ececf1; --muted: #9a9aa3; --line: #2a2a30; --code: #1e1e24; --accent: #8da2fb; --howto: #63d3a1; --example: #b197fc; --pitfall: #ff8787; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; display: grid; grid-template-columns: 18rem 1fr; min-height: 100vh; }
nav { position: sticky; top: 0; height: 100vh; overflow: auto; border-right: 1px solid var(--line); padding: 1.25rem 1rem; font-size: 0.875rem; }
nav ul { list-style: none; margin: 0; padding-left: 0.75rem; }
nav > ul { padding-left: 0; }
nav li { margin: 0.15rem 0; }
nav a { color: var(--fg); text-decoration: none; }
nav a:hover { color: var(--accent); }
nav > ul > li > a { font-weight: 600; }
nav li.s-howto > a::before { content: "→ "; color: var(--howto); }
nav li.s-example > a::before { content: "‹› "; color: var(--example); }
nav li.s-pitfall > a::before { content: "! "; color: var(--pitfall); font-weight: 700; }
main { padding: 2rem 3rem 6rem; max-width: 56rem; }
main h2 { margin-top: 3.5rem; padding-top: 1.5rem; border-top: 1px solid var(--line); }
main h3 { margin-top: 2.5rem; }
main h4 { margin-top: 1.75rem; }
code { background: var(--code); border-radius: 4px; padding: 0.1em 0.35em; font-size: 0.9em; }
pre { background: var(--code); border-radius: 8px; padding: 1rem; overflow: auto; }
pre code { background: none; padding: 0; font-size: 0.85rem; }
table { border-collapse: collapse; width: 100%; margin: 1rem 0; font-size: 0.925rem; }
th, td { border: 1px solid var(--line); padding: 0.4rem 0.6rem; text-align: left; vertical-align: top; }
th { background: var(--code); }
blockquote { margin: 1rem 0; padding: 0.25rem 1rem; border-left: 3px solid var(--line); color: var(--muted); }
a { color: var(--accent); }
.kind { font-size: 0.7em; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; border-radius: 4px; padding: 0.15em 0.5em; vertical-align: middle; margin-right: 0.25rem; color: #fff; }
.kind-howto { background: var(--howto); }
.kind-example { background: var(--example); }
.kind-pitfall { background: var(--pitfall); }
.doc-preview { margin: 1.25rem 0; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; background: var(--code); }
.doc-preview figcaption { display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; padding: 0.65rem 1rem; border-bottom: 1px solid var(--line); font-size: 0.875rem; }
.doc-preview__caption { margin: 0.5rem 1rem 0; color: var(--muted); font-size: 0.875rem; }
.doc-preview pre { margin: 0; border-radius: 0; }
.doc-callout { margin: 1.25rem 0; padding: 0.85rem 1rem; border-left: 3px solid var(--accent); border-radius: 0 8px 8px 0; background: var(--code); }
.doc-callout--tip { border-left-color: var(--howto); }
.doc-callout--warning { border-left-color: var(--pitfall); }
.doc-callout p { margin: 0.35rem 0 0; }
@media (max-width: 60rem) { body { grid-template-columns: 1fr; } nav { position: static; height: auto; border-right: 0; border-bottom: 1px solid var(--line); } main { padding: 1.5rem 1rem 4rem; } }
</style>
</head>
<body>
<nav><ul>${nav}</ul></nav>
<main>
${body}
</main>
</body>
</html>
`;
}

function site() {
  const out = path.resolve(repo, opt('--out', 'build/docs'));
  fs.mkdirSync(out, { recursive: true });
  const markdown = siteMarkdown();
  fs.writeFileSync(path.join(out, 'mosetta.md'), markdown);
  fs.writeFileSync(path.join(out, 'index.html'), siteHtml(markdown));
  console.log(`${rel(path.join(out, 'mosetta.md'))}, ${rel(path.join(out, 'index.html'))} — ${documented.length} package(s)`);
}

async function snapshot() {
  check();
  const out = path.resolve(repo, opt('--out', 'build/reference'));
  await exportReference({ repo, out, documented, knownTiles, images });
  console.log(`${rel(out)}/api-v1.json — ${documented.length} package(s), ${images.size} image(s)`);
}

const commands = { check, emit, site, list, export: snapshot };
if (!commands[command]) {
  console.error(`docs: unknown command ${command} — check | emit | site | list | export`);
  process.exit(2);
}
await commands[command]();
