// A SITE'S ICON, the words without the action around them (site.server.ts holds the action): the
// person's own site only, any member of it; none, a picture copied in, or one drawn — a picture that
// cannot be had is the answer unless a drawing was asked for in its place.
import type { IProjectIcon } from '@mosetta/cloudflare/icons';
import type { IProjectRecord, IProjectRegistry, IUserRef } from '@mosetta/tenancy';
import type { IIconAsk, TSiteIcon } from './siteCommon';

export interface ISiteIconWorld {
  readonly registry: Pick<IProjectRegistry, 'listFor' | 'setIcon'>;
  /** the project's icon over its stores and the model — null: the platform's template is not set */
  iconOf(project: IProjectRecord): Promise<Pick<IProjectIcon, 'set' | 'draw'> & { from(url: string): Promise<string> } | null>;
}

const said = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 300);

export async function setSiteIcon(world: ISiteIconWorld, person: IUserRef, ask: IIconAsk): Promise<TSiteIcon> {
  // any member of the site sets its icon — the person's own sites only
  const membership = (await world.registry.listFor(person)).find((m) => m.project.id === ask.id);
  if (!membership) return { ok: false, code: 'NO_SUCH_PROJECT', message: 'no such site of yours' };
  const { project } = membership;
  if (ask.remove) {
    return await world.registry.setIcon(project.id, null) ? { ok: true, icon: null } : { ok: false, code: 'NO_SUCH_PROJECT', message: 'no such site' };
  }
  const icon = await world.iconOf(project);
  if (!icon) return { ok: false, code: 'NO_PROVISIONING', message: 'the project keeps no PLATFORM_PROVIDERS among its secrets' };
  let url: string | null = null;
  if (ask.url) {
    try {
      url = await icon.from(ask.url);
    } catch (e) {
      if (!ask.draw) return { ok: false, code: 'BAD_PICTURE', message: said(e) };
    }
  }
  if (!url && ask.draw) {
    try {
      url = await icon.draw({ name: project.subdomain, about: ask.about ?? null, colors: ask.colors ?? [] });
    } catch (e) {
      return { ok: false, code: 'NOT_DRAWN', message: said(e) };
    }
    if (!url) return { ok: false, code: 'NOT_DRAWN', message: 'no icon could be drawn just now — try again' };
  }
  if (!url) return { ok: false, code: 'BAD_REQUEST', message: 'a picture\'s address, a drawing, or none' };
  return await icon.set(url) ? { ok: true, icon: url } : { ok: false, code: 'NOT_SET', message: 'the icon could not be set' };
}
