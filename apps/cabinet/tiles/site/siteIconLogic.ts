import type { IIconAsk, TSiteIcon } from './siteCommon';
import type { siteIconOver } from './siteIconStore';

/** This producer passes intent only; membership and Common editing authority belong to Root. */
export async function setSiteIcon(port: ReturnType<typeof siteIconOver>, input: IIconAsk): Promise<TSiteIcon> {
  const { id, ...ask } = input;
  try {
    return { ok: true, ...await port.set(id, ask) };
  } catch {
    return { ok: false, code: 'NOT_SET', message: 'The site icon could not be changed. Reload before trying again.' };
  }
}
