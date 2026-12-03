#!/usr/bin/env node
// THE DOCUMENTATION SITE'S PAGES on an installation: the platform's own site `docs`, a page for each
// conceptual guide, documented package, and a Fumadocs-inspired home page (`sitePages.mjs`), made
// from the doc comments in the code (`gather.mjs`) and guides (`guides.mjs`). Local diagram images
// referenced in guides and `@doc` comments are uploaded once through the site's native MCP media
// tools (`media_upload_url` → PUT → `complete_media` → `publish_media`).
//
//   node tools/docs/compose.mjs --cabinet https://platform.mosetta.dev --api https://api.mosetta.dev [--only core,react] [--publish]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { formatBlueprintRef, formatPrefabRef, parseBlueprintRef, parsePrefabRef } from '../../packages/core/src/naming.mjs';
import { mcpClient, tokenFor } from './mcpClient.mjs';
import { gatherDocs } from './gather.mjs';
import { gatherGuides } from './guides.mjs';
import { collectDiagramAssets, docsSitePages } from './sitePages.mjs';

const SITE = 'docs';
const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
};

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, word, i, all) => (word.startsWith('--') ? [...pairs, [word.slice(2), all[i + 1]?.startsWith('--') ? 'yes' : all[i + 1] ?? 'yes']] : pairs), []));
const { cabinet, api } = args;
if (!cabinet || !api) throw new Error('--cabinet <origin> and --api <origin> are needed');
const only = args.only && args.only !== 'yes' ? new Set(args.only.split(',')) : null;

const { repo, documented, index } = gatherDocs();
const git = (...words) => execFileSync('git', words, { cwd: repo, encoding: 'utf8' }).trim();
const commit = git('rev-parse', '--short', 'HEAD');
const dirty = git('status', '--porcelain', '--', 'packages') !== '';

const mcp = mcpClient(api, () => tokenFor(cabinet, api));
await mcp.initialize();
const call = (name, input) => mcp.json(name, { site: SITE, ...input });

// Upload local diagram illustrations referenced by hero, guides, and `@doc` comments via native
// MCP media tools so pages serve immutable CDN URLs rather than bloating blueprint JSON.
async function uploadLocalMedia(repoRelPath) {
  const absPath = path.join(repo, repoRelPath);
  if (!fs.existsSync(absPath)) throw new Error(`missing diagram asset: ${repoRelPath}`);
  const ext = path.extname(absPath).toLowerCase();
  const type = MIME_BY_EXT[ext];
  if (!type) throw new Error(`unsupported diagram image type (${ext}): ${repoRelPath}`);
  const bytes = fs.readFileSync(absPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const place = await call('media_upload_url', {
    scopeId: 'common',
    name: path.basename(absPath),
    type,
    size: bytes.length,
    sha256,
  });
  const put = await fetch(place.upload.url, {
    method: place.upload.method,
    headers: place.upload.headers,
    body: bytes,
  });
  if (!put.ok) throw new Error(`media PUT failed (${put.status}) for ${repoRelPath}`);
  await put.body?.cancel();
  const saved = await call('complete_media', { ticket: place.ticket });
  const published = await call('publish_media', { resourceId: saved.resourceId, incarnation: saved.incarnation });
  console.log(`media ${repoRelPath} -> ${published.url}`);
  return published.url;
}

// the blocks the pages are made of: the newest version of each the site has
const { blocks } = await call('list_blocks', {});
const newest = new Map(blocks.map((b) => [`${b.distribution}/${b.name}`, b.reference]));
const referenceOf = (palette) => (name) => {
  const reference = newest.get(`${palette}/${name}`);
  if (!reference) throw new Error(`the site has no block ${palette}/${name} — is the palette ${palette} released to it?`);
  return reference;
};
const refs = {
  ui: referenceOf('@mosetta/ui-kit-react'),
  docs: referenceOf('@mosetta/docs'),
  tile: (address) => newest.get(address) ?? null,
};

// a block's settings, as its released version describes them — where the site has its palette
const schemas = new Map();
for (const pkg of documented) {
  for (const module of pkg.modules) {
    const reference = module.kind === 'tile' ? newest.get(module.address) : null;
    if (!reference) continue;
    const described = await call('describe_block', { reference });
    if (described.settings) schemas.set(module, described.settings);
  }
}

const guides = gatherGuides();
const uploadedAssets = new Map();
for (const assetPath of collectDiagramAssets({ documented, guides, repo })) {
  if (!fs.existsSync(path.join(repo, assetPath))) continue;
  uploadedAssets.set(assetPath, await uploadLocalMedia(assetPath));
}

const pages = docsSitePages({
  documented,
  index,
  refs,
  guides,
  repo,
  imageUrlOf: (assetPath) => uploadedAssets.get(assetPath) ?? `/${assetPath}`,
  schemaOf: (module) => schemas.get(module) ?? null,
  generated: `Made from the code at commit \`${commit}\`${dirty ? ' with changes not committed yet' : ''} on ${new Date().toISOString().slice(0, 10)}.`,
});
if (only) {
  const unknown = [...only].filter((name) => !pages.some((page) => page.name === name));
  if (unknown.length) throw new Error(`--only: no page ${unknown.join(', ')} — the pages are ${pages.map((page) => page.name).join(', ')}`);
}

const listed = await call('list_pages', {});
const existing = new Map((Array.isArray(listed) ? listed : listed.pages ?? []).map((page) => [page.name, page]));

// Read the site's `theme` prefab (when present) to discover the current @mosetta/editor version for
// page roots and to wrap newly created pages in the site's frame.
let themeEditorVersion = args['editor-version'] && args['editor-version'] !== 'yes' ? args['editor-version'] : null;
let themePrefabRef = null;
try {
  const theme = await call('read_page', { kind: 'prefabs', name: 'theme', format: 'nodes' });
  const rootRef = theme.nodes?.find((n) => n.depth === 0)?.reference ?? '';
  const parsedRoot = parseBlueprintRef(rootRef);
  if (parsedRoot?.pkg === '@mosetta/editor' && parsedRoot.tile === 'page') {
    themeEditorVersion = themeEditorVersion ?? parsedRoot.version;
  }
  themePrefabRef = formatPrefabRef(SITE, 'theme');
} catch {
  // safe: a fresh docs site may not have a `theme` prefab yet
}

let refused = 0;

for (const page of pages) {
  if (only && !only.has(page.name)) continue;
  const held = existing.get(page.name);
  let draftId;
  let seq;
  let issues;
  let preview;
  let target = held?.target ?? null;
  if (held) {
    const drafts = [...held.drafts ?? []].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const kept = held.live ? null : drafts.shift();
    if (!held.live && !kept) throw new Error(`${page.name} was never published and has no draft to fill — delete it in the workbench (Pages) and run again`);
    for (const draft of drafts) await call('discard_draft', { name: page.name, target, draftId: draft.draftId });
    const opened = kept ?? await call('create_draft', { name: page.name, target });
    ({ draftId, seq } = opened);
    target = opened.target ?? target;
    const read = await call('read_page', { name: page.name, draftId, format: 'nodes' });
    const root = read.nodes.find((n) => n.depth === 0);
    const frame = read.nodes.find((n) => n.depth === 1 && parsePrefabRef(n.reference) !== null) ?? null;
    const parsedRoot = parseBlueprintRef(root?.reference ?? '');
    const rootVersion = parsedRoot?.pkg === '@mosetta/editor' && parsedRoot.tile === 'page' ? parsedRoot.version : null;
    const needsRootUpgrade = Boolean(themeEditorVersion && rootVersion && rootVersion !== themeEditorVersion);
    const edited = needsRootUpgrade
      ? await call('save_draft', {
        name: page.name,
        target,
        draftId,
        seq: read.seq ?? seq,
        page: {
          id: root.id,
          reference: formatBlueprintRef({ pkg: '@mosetta/editor', version: themeEditorVersion, tile: 'page' }),
          fallback: formatBlueprintRef({ pkg: '@mosetta/editor', version: themeEditorVersion, tile: 'hostFallback' }),
          pattern: page.route,
          ssr: true,
          meta: page.meta,
          children: [frame ? { id: frame.id, reference: frame.reference, children: [page.layout] } : page.layout],
        },
      })
      : await call('edit_draft', {
        name: page.name,
        target,
        draftId,
        seq: read.seq ?? seq,
        ops: [
          ...read.nodes.filter((n) => n.parent === (frame ?? root).id).map((n) => ({ op: 'remove', node: n.id })),
          { op: 'insert', parent: (frame ?? root).id, block: page.layout },
          { op: 'meta', meta: page.meta },
          { op: 'route', pattern: page.route },
          { op: 'ssr', value: true },
        ],
      });
    ({ seq, preview } = edited);
    target = edited.target ?? target;
    issues = edited.settingsIssues;
  } else {
    const made = await call('create_page', {
      name: page.name,
      scopeId: 'common',
      pattern: page.route,
      meta: page.meta,
      children: [themePrefabRef ? { id: 'site', reference: themePrefabRef, children: [page.layout] } : page.layout],
    });
    ({ draftId, seq, preview } = made);
    target = made.target ?? target;
    issues = made.settingsIssues;
    if (themeEditorVersion) {
      const saved = await call('save_draft', {
        name: page.name,
        target,
        draftId,
        seq,
        page: {
          id: page.name,
          reference: formatBlueprintRef({ pkg: '@mosetta/editor', version: themeEditorVersion, tile: 'page' }),
          fallback: formatBlueprintRef({ pkg: '@mosetta/editor', version: themeEditorVersion, tile: 'hostFallback' }),
          pattern: page.route,
          ssr: true,
          meta: page.meta,
          children: [themePrefabRef ? { id: 'site', reference: themePrefabRef, children: [page.layout] } : page.layout],
        },
      });
      ({ seq, preview } = saved);
      target = saved.target ?? target;
      issues = saved.settingsIssues;
    }
  }
  console.log(`${page.name} ${page.route}: draft ${draftId} seq ${seq}${preview ? ` ${preview}` : ''}`);
  if (issues && (!Array.isArray(issues) || issues.length)) {
    refused += 1;
    console.error(`  settings issues — not published: ${JSON.stringify(issues).slice(0, 2000)}`);
    continue;
  }
  if (args.publish) {
    const published = await call('publish_page', { name: page.name, target, draftId, title: `From the code at ${commit}` });
    console.log(`  published: live ${published.live}${published.address ? ` ${published.address}` : ''}`);
  }
}

if (refused) {
  console.error(`${refused} page(s) came with settings issues`);
  process.exit(1);
}
