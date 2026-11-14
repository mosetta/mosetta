// A SITE'S ICON AS THE CABINET REACHES IT: the icon is the site's own data, kept in its content
// (`@mosetta/content/siteIcon`) — the cabinet writes it there with the platform's store template, as
// it leaves a new site its notes and its first task, and tells the site its content changed. A model
// draws one where the cabinet holds a model's key.
import { iconDataPath } from '@mosetta/content/paths';
import { readSiteIcon, removeSiteIcon, siteIconAddress, writeSiteIcon } from '@mosetta/content/siteIcon';
import type { TSiteIconPicture } from '@mosetta/content/siteIcon';
import { contentDocuments, markSiteChanged } from '@mosetta/cloudflare/provisioning';
import type { IContentStore } from '@mosetta/cloudflare/provisioning';
import { drawIcon } from '@mosetta/cloudflare/icons';
import type { IIconBrief } from '@mosetta/cloudflare/icons';
import type { IModelKeys } from '@mosetta/cloudflare/models';

/** a site's icon, where the cabinet sets it */
export interface ISiteIconHere {
  /** the picture kept as the site's icon — its address, as the site serves it */
  keep(picture: TSiteIconPicture): Promise<string>;
  /** the site goes back to no icon of its own */
  remove(): Promise<void>;
  /** a new one drawn, as SVG — away from the one it has; null: no model here, or it drew nothing usable */
  draw(brief: IIconBrief): Promise<string | null>;
  /** whether the site keeps an icon of its own */
  has(): Promise<boolean>;
}

/** `origin` — the site's own address (`https://shop.mosetta.app`): where its icon is served */
export function siteIconOver(store: IContentStore, origin: string, model: { readonly keys: IModelKeys; readonly model: string } | null): ISiteIconHere {
  const documents = contentDocuments(store);
  return {
    keep: async (picture) => {
      const { tag } = await writeSiteIcon(documents, picture);
      await markSiteChanged(store);
      return `${origin}${siteIconAddress(tag)}`;
    },
    remove: async () => {
      await removeSiteIcon(documents);
      await markSiteChanged(store);
    },
    has: async () => (await readSiteIcon(documents)) !== null,
    draw: async (brief) => {
      if (!model) return null;
      const now = await readSiteIcon(documents);
      const held = now?.type === 'image/svg+xml' ? await documents.read(iconDataPath(now.tag)).catch(() => null) as { svg?: unknown } | null : null;
      return drawIcon(model, { ...brief, previous: brief.previous ?? (typeof held?.svg === 'string' ? held.svg : null) });
    },
  };
}
