import { Errors } from '@mosetta/core';
import type { IIconAsk, TSiteIcon } from './siteCommon';
import type { ISiteIconPort } from './siteIconStore';

/** Translates site-icon update intents through the Root port into safe structured results. */
export class SiteIconService {
  constructor(private readonly port: ISiteIconPort) {}

  async update(input: IIconAsk): Promise<TSiteIcon> {
    const { id, ...ask } = input;
    try {
      return { ok: true, ...await this.port.set(id, ask) };
    } catch (caught) {
      // safe: icon update failure is reported as a structured domain error without exposing internals
      Errors.toError(caught);
      return { ok: false, code: 'NOT_SET', message: 'The site icon could not be changed. Reload before trying again.' };
    }
  }
}

/** @deprecated Use `new SiteIconService(port).update(input)` instead. */
export function setSiteIcon(port: ISiteIconPort, input: IIconAsk): Promise<TSiteIcon> {
  return new SiteIconService(port).update(input);
}
