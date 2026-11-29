import type { ISiteIconAsk, ISiteIconResult } from '@mosetta/content/siteIconMutations';

/** The private Root broker owns the target registry, credentials, model settings and storage. */
export interface ISiteIconPlatform {
  siteIcon(input: ISiteIconAsk & { readonly projectId: string }): Promise<ISiteIconResult>;
}

export interface ISiteIconPort {
  set(projectId: string, ask: ISiteIconAsk): Promise<ISiteIconResult>;
}

/** Adapter forwarding site-icon mutation intents to the private Root platform port. */
export class SiteIconPort implements ISiteIconPort {
  constructor(private readonly platform: ISiteIconPlatform) {}

  set(projectId: string, ask: ISiteIconAsk): Promise<ISiteIconResult> {
    return this.platform.siteIcon({ ...ask, projectId });
  }
}

/** @deprecated Use `new SiteIconPort(platform)` instead. */
export function siteIconOver(platform: ISiteIconPlatform): ISiteIconPort {
  return new SiteIconPort(platform);
}
