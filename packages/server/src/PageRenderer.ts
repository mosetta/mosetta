import { collectBrowserBoot, tileDescriptorsOf, mosaicTileSlice } from './scriptEntries';
import { alignPage } from './versionAlignment';
import type { IBlueprint, IPageRenderer, IRenderOptions } from './types';

// embed JSON safely inside <script> (prevent </script> / <!-- breakout)
const safeJson = (v: unknown): string => JSON.stringify(v).replace(/</g, '\\u003c');
const escapeHtml = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const withSlash = (u: string): string => (u.endsWith('/') ? u : u + '/');

// SPA shell for SSG/static hosting: page tree JSON + the boot scripts; the client draws the
// content. base '' → relative refs from the public root, and NO hostBase is stamped — the runtime
// resolves '.' against the page's own URL (the page sits at the provider root). The worker path
// uses the ssr module (shellElement) instead; this string renderer stays the pure-provider-hosting
// case. Boot: preload hints for the transitive closure + stylesheets of the
// styled non-lazy tree, then #pageContent FIRST among boot scripts (the resolver prolog reads
// it), the loader co-located with the root's script facet, one systemjs-module entry per script
// facet of the tree. A root without a listed facet ships with the page data embedded but NO
// boot scripts.
export class ShellRenderer implements IPageRenderer {
  render(page: IBlueprint, { providerOrigin, preview, catalog }: IRenderOptions): string {
    const base = providerOrigin ? withSlash(providerOrigin) : '';
    // livereload no longer lives here: the loader's dev prolog listens to SSE itself —
    // dev-mode knowledge stayed with the build
    // the flag must exist BEFORE any boot script runs — BlueprintRoot reads it to wrap the tree
    // in ProvidePreview (the whole iframe realm is a preview)
    const previewMark = preview ? '\n<script>window.__mosettaPreview=true</script>' : '';

    // the unified catalog: boot tags/preloads/styles come from it; the page's closure slice
    // travels IN THE ENVELOPE — the browser runtime handles loading with the same structure
    // …over the page ALIGNED (versionAlignment.ts): one copy of each framework package, its rule resolved
    const view = alignPage(page, tileDescriptorsOf(catalog));
    const boot = collectBrowserBoot(view.doc, view.catalog);
    const envelope = { ...(view.doc as object), catalog: mosaicTileSlice(view.doc, view.catalog) };
    // SRI: cross-origin integrity requires CORS → crossorigin=anonymous
    const sri = (l: { integrity?: string }): string => (l.integrity ? ` integrity="${l.integrity}" crossorigin="anonymous"` : '');
    // a stylesheet is fetched with CORS whether it has a hash or not: the copy the browser keeps then
    // carries the CDN's CORS headers, and a later CORS read of the same file (the editor's modules
    // tool) is answered from it instead of failing on a copy kept without them
    const sheet = (l: { integrity?: string }): string => (l.integrity ? sri(l) : ' crossorigin="anonymous"');
    const links = boot.preloadPaths.map((l) => `\n<link rel="preload" as="script" href="${base}${l.path}"${sri(l)}>`).join('')
      + boot.stylePaths.map((l) => `\n<link rel="stylesheet" href="${base}${l.path}"${sheet(l)}>`).join('');
    const bootTags = `\n<script id="pageContent" type="application/json">${safeJson(envelope)}</script>`
      + (boot.scriptEntries
        ? `\n<script src="${base}${boot.loaderPath}" crossorigin="anonymous"></script>`
          + boot.entryLinks.map((l) => `\n<script type="mosetta-module" src="${base}${l.path}"${sri(l)}></script>`).join('')
        : '');

    // the page's own words in the head: a title is what a tab, a search result and a share
    // card show; the rest of the head (canonical, hreflang, OG) belongs to the SEO feature
    const meta = (page as { meta?: { title?: unknown; description?: unknown } }).meta;
    const title = typeof meta?.title === 'string' && meta.title ? escapeHtml(meta.title) : 'mosetta';
    const description = typeof meta?.description === 'string' && meta.description
      ? `\n<meta name="description" content="${escapeHtml(meta.description)}">`
      : '';
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>${description}
<style>html,body,#root{margin:0;padding:0}</style>${links}${previewMark}${bootTags}
</head>
<body>
<div id="root"></div>
</body>
</html>`;
  }
}
