import { enrichArticleLists } from '@mosetta/content/articleLists';
import type { IPageMeta } from '@mosetta/content/articleLists';
import { metaInLanguage } from '@mosetta/content/i18n-host';
import type { ILanguages } from '@mosetta/content/i18n';
import { EMPTY_SITE_MANIFEST, MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import type { ISiteManifest } from '@mosetta/content/manifest';
import { versionPath } from '@mosetta/content/paths';
import { prefabAsPage, projectNamespaceOf, UnitExpander, UnitLoaders, withoutDistributions } from '@mosetta/content/units';
import type { IBlueprintNodeDoc, IPrefabDoc, IUnitRef, IUnitSource } from '@mosetta/content/units';
import type { IRouteMatch } from '@mosetta/core';
import type { ConnectorHandle } from '@mosetta/stores';
import { editorStandIn, requestedEditorBridge, withEditorBridge } from '../editorBridge';
import { languagesOfConfig } from '../internal/httpHelpers';
import { parsePreviewToken, previewDocPath, previewTargetLabel } from '../previewToken';
import type { TTileDescriptors } from '../scriptEntries';
import { seoHeadTags, siteIconOf } from '../seo';
import type { IBlueprint } from '../types';
import type { IAlignedPage } from '../versionAlignment';
import { linkIdsOf } from './closureLinker';
import { collectPageBoot, lookOf, providersOf, renderShellDocument, routeOf } from './shellHtml';
import type { ILinkedClosure, IShellOptions, ISiteLineEnv, ISsrBinding } from './types';

export interface ILoadedPreview {
  readonly doc: IBlueprint;
  readonly route: IRouteMatch;
  readonly languages: ILanguages;
}

async function readManifestOrEmpty(content: ConnectorHandle): Promise<ISiteManifest> {
  return content.get(MANIFEST_PATH)
    .then(async (r) => {
      if (!r.ok) {
        await r.body?.cancel();
        return EMPTY_SITE_MANIFEST;
      }
      return parseSiteManifest(await r.json().catch(() => null)) ?? EMPTY_SITE_MANIFEST;
    })
    .catch(() => EMPTY_SITE_MANIFEST);
}

/** Reads a draft or revision preview document, expands prefabs, enriches article lists, and attaches any editor bridge. */
export async function readPreviewDocument(options: {
  readonly request: Request;
  readonly env: ISiteLineEnv | undefined;
  readonly content: ConnectorHandle;
  readonly catalog: TTileDescriptors;
  readonly base: string;
  readonly baseOfNamespace: (ns: string) => string | undefined;
}): Promise<ILoadedPreview | Response> {
  const { request, env, content, catalog, base, baseOfNamespace } = options;
  const previewUrl = new URL(request.url);
  const target = parsePreviewToken(previewUrl.searchParams.get('previewToken') ?? '');
  if (!target) {
    return new Response('preview: expected ?previewToken=<page>.<draftId> or <page>.r<rev>', { status: 400 });
  }
  const manifestRead = readManifestOrEmpty(content);
  const res = await content.get(previewDocPath(target));
  if (!res.ok) {
    await res.body?.cancel();
    return new Response(`preview: ${previewTargetLabel(target)} not found`, { status: 404 });
  }
  const manifest = await manifestRead;
  const ownPrefab = UnitLoaders.fromManifest(manifest, (key) => content.get(key));
  const routeBlob = new Map(manifest.routes.map((r) => [`${r.name}@${r.rev}`, r.blob]));
  const articles = {
    routes: () => Promise.resolve(manifest.routes),
    meta: async (name: string, rev: number): Promise<IPageMeta | null> => {
      const blob = routeBlob.get(`${name}@${rev}`) ?? versionPath('pages', name, rev);
      const docRes = await content.get(blob);
      if (!docRes.ok) {
        await docRes.body?.cancel();
        return null;
      }
      const meta = ((await docRes.json()) as { meta?: unknown }).meta;
      return meta && typeof meta === 'object' ? meta : null;
    },
  };
  const languages = languagesOfConfig(manifest.config);
  const namespace = projectNamespaceOf(manifest.config);
  const prefabs = UnitLoaders.fromDistribution((ns) => baseOfNamespace(ns) ?? base);
  const liveUnit = (unit: IUnitRef): Promise<IUnitSource | null> => (unit.namespace === namespace ? ownPrefab(unit.name) : prefabs(unit));
  const read: unknown = await res.json();
  const draftDoc: IBlueprintNodeDoc = target.kind === 'prefabs' ? prefabAsPage(read as IPrefabDoc) : (read as IBlueprintNodeDoc);
  const disabled = env?.DISABLED_NAMESPACES ?? [];
  const bridgeId = requestedEditorBridge(previewUrl, catalog);
  const expanded = withoutDistributions((await UnitExpander.expand(draftDoc, liveUnit)).doc, disabled, bridgeId ? editorStandIn(bridgeId) : undefined);
  const stored = await enrichArticleLists(expanded, articles) as unknown as IBlueprint;
  const route = routeOf(stored.pattern, previewUrl, languages);
  return { doc: bridgeId ? withEditorBridge(stored, bridgeId, disabled) : stored, route, languages };
}

/** Renders a preview page (draft or revision), degrading to the shell on SSR errors. */
export async function renderPreviewDocument(options: {
  readonly binding: ISsrBinding;
  readonly request: Request;
  readonly env: ISiteLineEnv | undefined;
  readonly base: string;
  readonly tileHostBases: Readonly<Record<string, string>>;
  readonly view: IAlignedPage<IBlueprint>;
  readonly route: IRouteMatch;
  readonly languages: ILanguages;
  readonly origin?: string | null;
  readonly link: ((ids: readonly string[]) => Promise<ILinkedClosure>) | null;
}): Promise<Response> {
  const { binding, request, env, base, tileHostBases, view, route, languages, origin, link } = options;
  const doc = view.doc;
  const { boot, slice } = collectPageBoot(view, tileHostBases);
  const previewShell = (ssrRendered: boolean): IShellOptions => ({
    envelope: {
      ...doc,
      meta: metaInLanguage((doc as { meta?: IPageMeta }).meta, route.lang ?? languages.defaultLanguage),
      route,
      hostBase: base,
      ...providersOf(tileHostBases),
      ssrRendered,
      catalog: slice,
      ...(origin ? { origin } : {}),
      ...lookOf(env),
    },
    preview: true,
    boot,
    app: null,
    seo: seoHeadTags({ publicOrigin: '', pathname: '/', lang: '', languages, meta: (doc as { meta?: IPageMeta }).meta, preview: true, icon: siteIconOf(request) }),
  });
  const ids = link ? linkIdsOf(view) : [];
  if (!link || !ids.length) return renderShellDocument(binding, request, previewShell(false));
  try {
    const closure = await link(ids);
    return await renderShellDocument(binding, request, { ...previewShell(closure.app !== null), ...closure, degraded: closure.app === null });
  } catch (caught) {
    // fallback: preview SSR failure degrades to the client shell so the canvas still loads
    console.error('[mosetta ssr] preview server render failed — degrading to the shell:', caught);
    return renderShellDocument(binding, request, { ...previewShell(false), degraded: true });
  }
}
