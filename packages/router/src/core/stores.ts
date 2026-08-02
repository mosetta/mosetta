// The application's store model: JUST base URLs — symmetric public/private pairs,
// one per provider plus the app's content pair (live pages + runtime files / drafts + router).
// How the URLs relate to each other (same host, four buckets, whatever) is NOBODY's knowledge:
// the model carries no origin identity. A provider's identity, where one is needed (verdict
// `ref.provider`), is its publicBase. Zod/di-free — shared by the authoring surface (router
// context) AND the runner (store resolution). Base URLs are not secrets; keys for private stores
// live in the runner's registry only.

export interface IStorePair {
  publicBase: string;
  privateBase: string;
}

// a provider's pair — same shape, kept as a named alias for the authoring surface
export type IProviderStores = IStorePair;

export interface IRouterStores {
  // [0] is the app's primary provider (the app's own distribution)
  providers: IProviderStores[];
  content: IStorePair;
}

const withSlash = (u: string): string => (u.endsWith('/') ? u : `${u}/`);

// CONFIG-LEVEL SUGAR for dev / small installs: one server serves all four stores under path
// prefixes — this constructor is the only place that knows that. Everything downstream sees
// four independent base URLs; prod registry entries are four explicit URLs and never call this.
export function storesFromSingleOrigin(origin: string): IRouterStores {
  if (!origin) {
    return { providers: [], content: { publicBase: '', privateBase: '' } };
  }
  const base = withSlash(origin);
  return {
    providers: [{ publicBase: base, privateBase: `${base}private/` }],
    content: { publicBase: `${base}__distrojs__/`, privateBase: `${base}__distrojs__/content/` },
  };
}
