import { parseBlueprintRef } from '@mosetta/core/naming';
import type { IContentPaletteOrigin, IProjectTemplateEntry } from '@mosetta/tenancy';
import { SYSTEM_PALETTE_OWNERS } from '../../palettes/systemPaletteOwners';
import type { IProjectTemplateEntity } from './platformTemplate';

/** Canonical project subdomain owning `@mosetta/editor` and the Workbench shell. */
export const CANONICAL_EDITOR_PROJECT = SYSTEM_PALETTE_OWNERS['@mosetta/editor'];

/** First-level `/workbench/<segment>` slugs reserved exclusively for core `@mosetta/editor` routes. */
export const WORKBENCH_RESERVED_SEGMENTS: ReadonlySet<string> = new Set([
  'pages',
  'prefabs',
  'palettes',
  'api',
  'actions',
  'database',
  'mcp',
  'domains',
  'secrets',
  'scopes',
  'people',
  'roles',
  'memory',
  'assistant',
]);

interface IWorkbenchTemplate {
  readonly configurationId: string;
  readonly templateEntities: readonly IProjectTemplateEntry[];
}

// Optional applications supply their own locked pages after installation.
const OMITTED_TEMPLATE_PAGES = new Set([
  'workbenchTelemetry', 'workbenchTelemetryEvents', 'workbenchTelemetryMetrics', 'workbenchTelemetryCatalog',
]);

export function workbenchTemplateEntries(template: IWorkbenchTemplate): readonly IProjectTemplateEntry[] {
  return template.configurationId === 'mosetta-template-v1'
    ? template.templateEntities.filter((entry) => !(
      entry.kind === 'pages' && (entry.name === 'mcp' || (entry.locked && OMITTED_TEMPLATE_PAGES.has(entry.name)))
    ))
    : template.templateEntities;
}

const CORE_WORKBENCH_SLOTS = new Set(['workbench', 'workbenchList', 'workbenchEditor']);

/** Managed Workbench page slots owned by `@mosetta/editor`. */
export const WORKBENCH_EDITOR_SLOTS: ReadonlyMap<string, string> = new Map([
  ['workbench', '/workbench/{...rest}'],
  ['workbenchList', '/workbench/{kind}'],
  ['workbenchEditor', '/workbench/{kind}/{name}'],
  ['workbenchPalettes', '/workbench/palettes/{...name}'],
  ['workbenchApi', '/workbench/api/{...rest}'],
  ['workbenchActions', '/workbench/actions'],
  ['workbenchDatabase', '/workbench/database'],
  ['workbenchMcp', '/workbench/mcp'],
  ['workbenchDomains', '/workbench/domains'],
  ['workbenchSecrets', '/workbench/secrets'],
  ['workbenchScopes', '/workbench/scopes/{...rest}'],
  ['workbenchPeople', '/workbench/people/{...rest}'],
  ['workbenchRoles', '/workbench/roles/{...rest}'],
  ['workbenchMemory', '/workbench/memory'],
  ['workbenchAssistant', '/workbench/assistant'],
]);

/** Dedicated section slots added onto existing managed shells and optionally copied from templates. */
export const WORKBENCH_ADDED_SLOTS: ReadonlySet<string> = new Set(
  [...WORKBENCH_EDITOR_SLOTS.keys()].filter((name) => !CORE_WORKBENCH_SLOTS.has(name)),
);

/** Optional template pages copied into new `mosetta-template-v1` projects once present on the template. */
export const WORKBENCH_OPTIONAL_TEMPLATE_PAGES: readonly IProjectTemplateEntry[] = [
  ...WORKBENCH_ADDED_SLOTS,
  'workbenchMedia',
].map((name) => ({ kind: 'pages' as const, name, locked: true }));

function mediaLibraryOrigin(entity: Pick<IProjectTemplateEntity, 'name'>, document: unknown): IContentPaletteOrigin | undefined {
  const doc = document as { pattern?: string; children?: Array<{ children?: Array<{ reference?: string }> }> };
  if (entity.name !== 'workbenchMedia' || doc.pattern !== '/workbench/media') return undefined;
  const leaf = doc.children?.[0]?.children?.[0]?.reference;
  const parsed = leaf ? parseBlueprintRef(leaf) : null;
  if (parsed?.pkg !== '@mosetta/media-library' || !/^\d+\.\d+\.\d+$/.test(parsed.version)) return undefined;
  return { palette: parsed.pkg, version: parsed.version, entry: entity.name };
}

/** Carry the Workbench page release into the same seed transaction as the authenticated template. */
export function workbenchOrigin(entity: Pick<IProjectTemplateEntity, 'kind' | 'name' | 'locked'>, document: unknown): IContentPaletteOrigin | undefined {
  if (entity.kind !== 'pages' || !entity.locked) return undefined;
  const mediaOrigin = mediaLibraryOrigin(entity, document);
  if (mediaOrigin) return mediaOrigin;
  if (!WORKBENCH_EDITOR_SLOTS.has(entity.name)) return undefined;
  const { reference, pattern } = document as { reference?: string; pattern?: string };
  const root = reference ? parseBlueprintRef(reference) : null;
  if (root?.pkg !== '@mosetta/editor' || root.facet !== 'component' || root.tile !== 'page'
    || WORKBENCH_EDITOR_SLOTS.get(entity.name) !== pattern || !/^\d+\.\d+\.\d+$/.test(root.version)) return undefined;
  return { palette: root.pkg, version: root.version, entry: entity.name };
}
