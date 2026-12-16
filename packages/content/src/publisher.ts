import { formatTileId, parseBlueprintRef } from '@mosetta/core/naming';
import { ContentBaseError } from './errors';
import { ContentRepository } from './repository';
import type { TContentKind, IContentMeta, IBlueprintNodeDoc, IPageDoc, IPrefabDoc, IModuleDescriptor } from './model';
import { publishedFormOf } from './model';
import { endpointEntryOf, endpointSpecOf, isEndpointDoc, isReservedRoute } from './endpoints';
import { prefabAsPage, projectNamespaceOf, unitOf } from './units';
import { privateTileIdsOf } from './roots';
import { CONFIG_PATH, metaPath } from './paths';
import type { IContentTransport } from './transport';
import type { TContentSchemas } from './schemas';

export interface IContentPublicationCatalog {
  descriptors(refs?: readonly string[]): Promise<readonly IModuleDescriptor[]>;
}
export type TPublicationSettingsIssues = (
  page: IPageDoc,
  descriptors: readonly IModuleDescriptor[],
) => readonly string[] | Promise<readonly string[]>;
export interface IContentPublishInput { readonly name: string; readonly draftId: string; readonly kind?: TContentKind; readonly title?: string }

export class PublishValidationError extends ContentBaseError {
  readonly issues: string[];

  constructor(issues: string[]) {
    super({
      appErrorType: 'PUBLISH_VALIDATION',
      message: `publish validation failed: ${issues.join('; ')}`,
      status: 400,
      exposure: 'public',
    });
    this.issues = issues;
  }
}

export const publicationPageOf = (kind: TContentKind, doc: unknown): IPageDoc => (kind === 'prefabs' ? prefabAsPage(doc as IPrefabDoc) : doc as IPageDoc);

export function collectNodeReferences(node: IBlueprintNodeDoc, into: Set<string>): void {
  into.add(node.reference);
  for (const child of node.children ?? []) collectNodeReferences(child, into);
}

export function pageReferences(page: IPageDoc): string[] {
  const refs = new Set<string>();
  collectNodeReferences(page, refs);
  if (page.fallback) refs.add(page.fallback);
  return [...refs];
}

/** A tree's references checked against the catalog and prefab nesting rules. */
export function referenceIssues(
  ...args: [refs: readonly string[], known: ReadonlySet<string>, kind: TContentKind, name: string]
): string[] {
  const [refs, known, kind, name] = args;
  const holdsPrefabs = kind === 'pages' || name === 'pagePreset';
  return refs.flatMap((ref) => {
    if (unitOf(ref) !== null) return holdsPrefabs ? [] : [`a prefab cannot hold a prefab: ${ref}`];
    if (known.has(ref)) return [];
    const parsed = parseBlueprintRef(ref);
    if (parsed && known.has(formatTileId(parsed))) return [];
    return [`unknown tile reference: ${ref}`];
  });
}

/** What an ADDRESS must be to go live: a route of the site's own and a valid server module handler. */
export function endpointIssues(doc: IPageDoc): string[] {
  if (!endpointSpecOf(doc)) return ['an address names a handler: {"kind": "handler", "handler": <its name>}'];
  if (isReservedRoute(doc.pattern)) return [`the route ${doc.pattern} is the host's own — an address cannot take it`];
  return endpointEntryOf(doc) ? [] : ['the address names no handler of a server module'];
}

/** Shared strict publication rules. The settings adapter belongs to the trusted caller. */
export class ContentPublisher {
  private readonly content: ContentRepository;

  private readonly catalog: IContentPublicationCatalog;

  private readonly transport: IContentTransport;

  private readonly settingsIssues: TPublicationSettingsIssues;

  constructor(
    ...args: [
      content: ContentRepository,
      catalog: IContentPublicationCatalog,
      transport: IContentTransport,
      settingsIssues: TPublicationSettingsIssues,
    ]
  ) {
    [this.content, this.catalog, this.transport, this.settingsIssues] = args;
  }

  /** a prefab of the project the page places must be published — a draft-only one would show nothing */
  private async unpublishedPrefabs(refs: readonly string[]): Promise<string[]> {
    const namespace = projectNamespaceOf(await this.transport.read(CONFIG_PATH).catch(() => null));
    const own = refs.map(unitOf).filter((unit) => unit !== null && unit.namespace === namespace);
    if (!own.length) return [];
    const names = await this.transport.list('prefabs/');
    const metas = await Promise.all(names.map(async (name) => ({ name, meta: await this.transport.read(metaPath('prefabs', name)) as IContentMeta | null })));
    const live = new Set(metas.filter((one) => one.meta?.live != null).map((one) => one.name));
    return own.filter((unit) => !live.has(unit!.name)).map((unit) => `the prefab ${unit!.name} is not published`);
  }

  /** the draft as the next live revision — its number; what it fails is a PublishValidationError */
  async publish(schemas: TContentSchemas, { name, draftId, kind = 'pages', title }: IContentPublishInput): Promise<number> {
    const { doc: stored } = await this.content.loadDraft<object>(kind, name, draftId);
    const doc = publishedFormOf(stored);
    const issues: string[] = [];

    const shape = (kind === 'prefabs' ? schemas.prefabDoc : schemas.pageDoc).safeParse(doc);
    if (!shape.success) issues.push(...shape.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));

    const edited = publicationPageOf(kind, doc);
    const address = kind === 'pages' && isEndpointDoc(doc);
    const refs = address ? [] : pageReferences(edited);
    let privateTiles: Set<string> | undefined;
    if (address) {
      issues.push(...endpointIssues(edited));
    } else {
      const descriptors = await this.catalog.descriptors(refs);
      const known = new Set(descriptors.map((d) => d.id));
      issues.push(...referenceIssues(refs, known, kind, name));
      issues.push(...await this.settingsIssues(edited, descriptors));
      privateTiles = privateTileIdsOf(descriptors);
    }
    const fromDrafts = (doc as IPageDoc).previewOverride;
    if (fromDrafts) issues.push(`this page shows blocks from drafts (${fromDrafts}) — release them, then take the released version in each block's version menu`);

    if (kind === 'pages') {
      const pattern = (doc as IPageDoc).pattern;
      const [prefabIssues, live] = await Promise.all([this.unpublishedPrefabs(refs), this.content.livePatterns()]);
      issues.push(...prefabIssues);
      for (const [other, otherPattern] of live) {
        if (other !== name && otherPattern === pattern) issues.push(`pattern ${pattern} is already live on page ${other}`);
      }
    }

    if (issues.length) throw new PublishValidationError(issues);
    return this.content.publish(kind, name, draftId, title, privateTiles?.size ? { privateTiles } : undefined);
  }
}
