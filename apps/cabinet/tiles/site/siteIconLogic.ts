// A SITE'S ICON, the words without the action around them (site.server.ts holds the action): the
// person's own site only, any member of it; none, a picture copied in, or one drawn — a picture that
// cannot be had is the answer unless a drawing was asked for in its place.
import { fetchedIcon, svgIcon } from '@mosetta/content/siteIcon';
import type { TSiteIconPicture } from '@mosetta/content/siteIcon';
import type { IProjectRecord, IProjectRegistry, IUserRef } from '@mosetta/tenancy';
import type { ICarriedIcons, IIconAsk, TSiteIcon } from './siteCommon';
import type { ISiteIconHere } from './siteIconStore';

export interface ISiteIconWorld {
  readonly registry: Pick<IProjectRegistry, 'listFor'>;
  /** the site's icon over its content and the model — null: the platform's template is not set */
  iconOf(project: IProjectRecord): Promise<Pick<ISiteIconHere, 'keep' | 'remove' | 'draw'> | null>;
  /** a picture at an address, as an icon's picture (default: read off the network) */
  readonly fetched?: (url: string) => Promise<TSiteIconPicture>;
}

const said = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 300);

export async function setSiteIcon(world: ISiteIconWorld, person: IUserRef, ask: IIconAsk): Promise<TSiteIcon> {
  // any member of the site sets its icon — the person's own sites only
  const membership = (await world.registry.listFor(person)).find((m) => m.project.id === ask.id);
  if (!membership) return { ok: false, code: 'NO_SUCH_PROJECT', message: 'no such site of yours' };
  const { project } = membership;
  const icon = await world.iconOf(project);
  if (!icon) return { ok: false, code: 'NO_PROVISIONING', message: 'the project keeps no PLATFORM_PROVIDERS among its secrets' };
  if (ask.remove) {
    await icon.remove();
    return { ok: true, icon: null };
  }
  let picture: TSiteIconPicture | null = null;
  if (ask.url) {
    try {
      picture = await (world.fetched ?? fetchedIcon)(ask.url);
    } catch (e) {
      if (!ask.draw) return { ok: false, code: 'BAD_PICTURE', message: said(e) };
    }
  }
  if (!picture && ask.draw) {
    let svg: string | null;
    try {
      svg = await icon.draw({ name: project.subdomain, about: ask.about ?? null, colors: ask.colors ?? [] });
    } catch (e) {
      return { ok: false, code: 'NOT_DRAWN', message: said(e) };
    }
    if (!svg) return { ok: false, code: 'NOT_DRAWN', message: 'no icon could be drawn just now — try again' };
    picture = svgIcon(svg);
  }
  if (!picture) return { ok: false, code: 'BAD_REQUEST', message: 'a picture\'s address, a drawing, or none' };
  try {
    return { ok: true, icon: await icon.keep(picture) };
  } catch (e) {
    return { ok: false, code: 'NOT_SET', message: said(e) };
  }
}

/**
 * ONE-OFF: the icons the registry kept as addresses, copied into each site's own content. A site
 * that keeps an icon of its own already is left as it is, so carrying again changes nothing; one
 * whose picture cannot be read any more is named, and the rest go on.
 */
export async function carryIcons(
  rows: readonly { readonly id: string; readonly icon: string }[],
  projectOf: (id: string) => Promise<IProjectRecord | null>,
  iconOf: (project: IProjectRecord) => Pick<ISiteIconHere, 'keep' | 'has'>,
  fetched: (url: string) => Promise<TSiteIconPicture> = fetchedIcon,
): Promise<ICarriedIcons> {
  const carried: string[] = [];
  const kept: string[] = [];
  const failed: { site: string; message: string }[] = [];
  for (const row of rows) {
    const project = await projectOf(row.id);
    if (!project) continue;
    try {
      const icon = iconOf(project);
      if (await icon.has()) {
        kept.push(project.subdomain);
        continue;
      }
      await icon.keep(await fetched(row.icon));
      carried.push(project.subdomain);
    } catch (e) {
      failed.push({ site: project.subdomain, message: said(e) });
    }
  }
  return { carried, kept, failed };
}
