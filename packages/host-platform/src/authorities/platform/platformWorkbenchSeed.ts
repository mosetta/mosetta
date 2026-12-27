import { parseBlueprintRef } from '@mosetta/core/naming';
import type { IContentPaletteOrigin, IProjectTemplateEntry } from '@mosetta/tenancy';
import { SYSTEM_PALETTE_OWNERS } from '../../palettes/systemPaletteOwners';
import type { IProjectTemplateEntity } from './platformTemplate';

/** Canonical project subdomain owning `@mosetta/editor` and the Workbench shell. */
export const CANONICAL_EDITOR_PROJECT = SYSTEM_PALETTE_OWNERS['@mosetta/editor'];

interface IWorkbenchTemplate {
  readonly configurationId: string;
  readonly templateEntities: readonly IProjectTemplateEntry[];
}

// Optional applications supply their own locked pages after installation.
const OMITTED_TEMPLATE_PAGES = new Set([
  'workbenchTelemetry', 'workbenchTelemetryEvents', 'workbenchTelemetryMetrics', 'workbenchTelemetryCatalog',
]);

/** Page names omitted when cloning managed pages from `mosetta-template-v1`, or `null` for custom templates. */
export function omittedTemplatePageNames(configurationId: string): readonly string[] | null {
  return configurationId === 'mosetta-template-v1' ? ['mcp', ...OMITTED_TEMPLATE_PAGES] : null;
}

export function workbenchTemplateEntries(template: IWorkbenchTemplate): readonly IProjectTemplateEntry[] {
  return template.configurationId === 'mosetta-template-v1'
    ? template.templateEntities.filter((entry) => !(
      entry.kind === 'pages' && (entry.name === 'mcp' || (entry.locked && OMITTED_TEMPLATE_PAGES.has(entry.name)))
    ))
    : template.templateEntities;
}

function mediaLibraryOrigin(entity: Pick<IProjectTemplateEntity, 'name'>, document: unknown): IContentPaletteOrigin | undefined {
  const doc = document as { children?: Array<{ children?: Array<{ reference?: string }> }> };
  if (entity.name !== 'workbenchMedia') return undefined;
  const leaf = doc.children?.[0]?.children?.[0]?.reference;
  const parsed = leaf ? parseBlueprintRef(leaf) : null;
  if (parsed?.pkg !== '@mosetta/media-library' || !/^\d+\.\d+\.\d+$/.test(parsed.version)) return undefined;
  return { palette: parsed.pkg, version: parsed.version, entry: entity.name };
}

/**
 * Infers the managed palette origin for locked pages authored by `@mosetta/editor` or
 * `@mosetta/media-library` strictly from the document's blueprint references (zero route hardcodes;
 * every managed page lives in its palette's `site-pages.json`).
 */
export function workbenchOrigin(entity: Pick<IProjectTemplateEntity, 'kind' | 'name' | 'locked'>, document: unknown): IContentPaletteOrigin | undefined {
  if (entity.kind !== 'pages' || !entity.locked) return undefined;
  const mediaOrigin = mediaLibraryOrigin(entity, document);
  if (mediaOrigin) return mediaOrigin;
  const { reference, pattern } = document as { reference?: string; pattern?: string };
  if (typeof pattern !== 'string' || !pattern.startsWith('/')) return undefined;
  const root = reference ? parseBlueprintRef(reference) : null;
  if (root?.pkg !== '@mosetta/editor' || root.facet !== 'component' || root.tile !== 'page'
    || !/^\d+\.\d+\.\d+$/.test(root.version)) return undefined;
  return { palette: root.pkg, version: root.version, entry: entity.name };
}
