import { mediaBytesMatchType } from '@mosetta/media/signature';
import { SitePortabilityService as PortableSiteArchives } from '@mosetta/host-platform/site-archive';
import type { ISitePortabilityConfig as IPortableConfig } from '@mosetta/host-platform/site-archive';

export type { ISiteExportResult, ISiteImportResult } from '@mosetta/host-platform/site-archive';
export interface ISitePortabilityConfig extends Omit<IPortableConfig, 'mediaBytesMatchType'> {}

export class SitePortabilityService extends PortableSiteArchives {
  constructor(config: ISitePortabilityConfig) {
    super({ ...config, mediaBytesMatchType });
  }
}
