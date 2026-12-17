// createRootRenderer: the ENGINE behind the SSR facet of an app module. Everything here is PROTOCOL:
// which artifacts enter the isolate and how they link (@mosetta/runtime/loader), the head channel's
// counting, preview tokens and the per-request draft, the boot data a shell has to carry, timeouts,
// and the rule that a failed render degrades to the shell rather than to a 500.
import { DEFAULT_LANGUAGES } from '@mosetta/content/i18n';
import { withOptionalSlash } from '../internal/httpHelpers';
import { withOverrides } from '../previewOverride';
import { alignLivePage, alignPage } from '../versionAlignment';
import { ClosureLinker, createTileDescriptorLoader } from './closureLinker';
import { resolveSlotExtensions } from './extensions';
import { renderLiveDocument, variantsOf } from './shellHtml';
import { SiteRequestHandler } from './siteHandler';
import type { IRootRenderer, IShellChannel, IShellRequest, ISiteLineEnv, ISsrBinding, ITileHostSnapshot } from './types';

export type { IRootRenderer, IShellChannel, IShellRequest, ISiteLineEnv, ISsrBinding, ITileHostSnapshot };

/** Creates the portable SSR root renderer bound to a framework rendering dialect (e.g. `@mosetta/react/ssr`). */
export function createRootRenderer(binding: ISsrBinding): IRootRenderer {
  const tileDescriptorFor = createTileDescriptorLoader();
  const siteHandler = new SiteRequestHandler(binding);
  // Reuse successful imports within a PAGE environment, never a failed promise or a previous root.
  const pageLinkers = new WeakMap<ISiteLineEnv, ClosureLinker>();

  return {
    async fetch(request: Request, env?: ISiteLineEnv): Promise<Response> {
      const base = withOptionalSlash(env?.PROVIDERS?.[0]?.publicBase ?? '');
      const descriptor = await tileDescriptorFor(env);
      if (env?.SITE === true) {
        return siteHandler.handle(request, env, { base, descriptor });
      }
      if (env?.PAGE && env.PREVIEW !== true) {
        const aligned = alignLivePage(withOverrides(env.PAGE, env.OVERRIDES), descriptor.catalog, { graph: descriptor.graph, variants: variantsOf(request) });
        const extensions = resolveSlotExtensions({
          doc: aligned.doc,
          catalog: aligned.catalog,
          disabledDistributions: env.DISABLED_NAMESPACES,
          disabledExtensions: env.DISABLED_EXTENSIONS,
          overrides: env.OVERRIDES,
        });
        const view = Object.keys(extensions).length
          ? alignPage({ ...aligned.doc, extensions }, descriptor.catalog, descriptor.graph)
          : aligned;
        const pageMeta = view.doc as { settings?: { versions?: unknown }; reference?: unknown };
        return renderLiveDocument({
          binding,
          request,
          env,
          base,
          tileHostBases: descriptor.tileHostBases,
          view,
          languages: env.LANGUAGES ?? DEFAULT_LANGUAGES,
          link: (ids) => {
            let linker = pageLinkers.get(env);
            if (!linker) {
              linker = new ClosureLinker({ binding, base, versions: pageMeta.settings?.versions, baseOf: descriptor.baseOf });
              pageLinkers.set(env, linker);
            }
            return linker.link(ids, pageMeta.reference);
          },
        });
      }
      return new Response('ssr: nothing to render — neither a site nor a page', { status: 500 });
    },
  };
}
