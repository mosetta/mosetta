import type { ISiteIconAsk, ISiteIconResult } from '@mosetta/content/siteIconMutations';

/** The private Root broker owns the target registry, credentials, model settings and storage. */
export interface ISiteIconPlatform {
  siteIcon(input: ISiteIconAsk & { readonly projectId: string }): Promise<ISiteIconResult>;
}
export function siteIconOver(platform: ISiteIconPlatform) {
  return { set: (projectId: string, ask: ISiteIconAsk) => platform.siteIcon({ ...ask, projectId }) };
}
