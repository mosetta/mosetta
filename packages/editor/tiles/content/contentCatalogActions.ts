// Catalog read server actions for the editor content module.
import { ContentRepository, ICatalogEntry, IDistributionEntry, ILibraryPrefabEntry } from '@mosetta/content';
import { CONTENT_REPOSITORY_TOKEN } from '@mosetta/content';
import { DiInject, DiServerAction, ICreateSchema } from '@mosetta/server-action/server';
import type { ZodType } from 'zod';
import { CATALOG_TOKEN, CatalogService, ContentAction } from './contentBase';
import {
  IPaletteDrafts,
  IPaletteRoles,
  listComponentsToken,
  paletteDraftsToken,
  paletteRolesToken,
} from './contentCommon';

/** Lists catalog components, distributions, and library prefabs for the editor palette. */
/** @action-case editor.content.list-components [auth,validation,happy,error,e2e] — List catalog components, distributions, and library prefabs */
@DiServerAction(listComponentsToken, { capabilities: [], optionalCapabilities: ['host.outbound'] })
export class ListComponentsAction extends ContentAction<{ types?: string[]; refs?: string[] }, { components: ICatalogEntry[]; distributions: IDistributionEntry[]; prefabs: ILibraryPrefabEntry[] }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<{ types?: string[]; refs?: string[] }> {
    return builder.object({ types: builder.array(builder.string()).optional(), refs: builder.array(builder.string()).optional() });
  }

  protected async run({ types, refs }: { types?: string[]; refs?: string[] }): Promise<{ components: ICatalogEntry[]; distributions: IDistributionEntry[]; prefabs: ILibraryPrefabEntry[] }> {
    const [components, distributions, prefabs] = await Promise.all([
      this.catalog.entries(types, refs),
      this.catalog.distributions(),
      this.catalog.libraryPrefabs(),
    ]);
    return { components, distributions, prefabs };
  }
}

/** Lists catalog palettes that declare workbench roles. */
/** @action-case editor.content.palette-roles [auth,validation,happy,error,e2e] — List catalog palettes declaring workbench roles */
@DiServerAction(paletteRolesToken, { capabilities: [] })
export class PaletteRolesAction extends ContentAction<{}, { palettes: IPaletteRoles[] }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<{}> {
    return builder.object({});
  }

  protected async run(): Promise<{ palettes: IPaletteRoles[] }> {
    return { palettes: await this.catalog.roles() };
  }
}

/** Lists draft builds published by the site's tile palettes. */
/** @action-case editor.content.palette-drafts [auth,validation,happy,error] — List draft builds published by tile palettes */
@DiServerAction(paletteDraftsToken, { capabilities: [] })
export class PaletteDraftsAction extends ContentAction<{}, { palettes: IPaletteDrafts[] }> {
  constructor(
    @DiInject(CONTENT_REPOSITORY_TOKEN) accessContent: ContentRepository,
    @DiInject(CATALOG_TOKEN) private readonly catalog: CatalogService,
  ) {
    super(accessContent);
  }

  protected inputSchema(builder: ICreateSchema['builder']): ZodType<{}> {
    return builder.object({});
  }

  protected async run(): Promise<{ palettes: IPaletteDrafts[] }> {
    return { palettes: await this.catalog.drafts() };
  }
}

export const CONTENT_CATALOG_ACTIONS = [
  ListComponentsAction,
  PaletteDraftsAction,
  PaletteRolesAction,
];
