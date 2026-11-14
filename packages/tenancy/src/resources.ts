// A PROJECT'S RESOURCES — what lies outside the platform and belongs to the project: the repository
// its site's code came from, the address of the site it moved away from. They are the site's own
// data, kept in its memory (the editor's module); this is the shape they are handed over in — what
// moving a site in leaves for the new site to take.
import type { IPerson } from './model';

/** what a resource names, by its kind */
export type TResourceLink
  = | { readonly kind: 'github'; readonly fullName: string; readonly installationId: number }
  | { readonly kind: 'web'; readonly url: string };

export interface IProjectResource {
  /** its kind and what it names — one resource a repository, one an address */
  readonly id: string;
  readonly link: TResourceLink;
  /** a few words for people: the repository's name, the old site's host */
  readonly title: string;
  /** who linked it, and how they were called then */
  readonly addedBy: IPerson;
  readonly addedAt: string;
}

/** the id a link is kept under: a repository's name and an address, as compared */
export function resourceIdOf(link: TResourceLink): string {
  return link.kind === 'github' ? `github:${link.fullName.toLowerCase()}` : `web:${link.url}`;
}
