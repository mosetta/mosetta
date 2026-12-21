import { parseBlueprintRef } from '@mosetta/core/naming';
import type { IContentPaletteOrigin, IProjectTemplateEntry } from '@mosetta/tenancy';
import type { IProjectTemplateEntity } from './platformTemplate';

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
    ? template.templateEntities.filter((entry) => !(entry.kind === 'pages' && entry.locked && OMITTED_TEMPLATE_PAGES.has(entry.name)))
    : template.templateEntities;
}

const CORE_WORKBENCH_SLOTS = new Set(['workbench', 'workbenchList', 'workbenchEditor']);

/** Managed Workbench page slots owned by `@mosetta/editor`. */
export const WORKBENCH_EDITOR_SLOTS: ReadonlyMap<string, string> = new Map([
  ['workbench', '/workbench/{...rest}'],
  ['workbenchList', '/workbench/{kind}'],
  ['workbenchEditor', '/workbench/{kind}/{name}'],
  ['workbenchMedia', '/workbench/media'],
  ['workbenchPalettes', '/workbench/palettes/{...name}'],
  ['workbenchApi', '/workbench/api/{...rest}'],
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
export const WORKBENCH_OPTIONAL_TEMPLATE_PAGES: readonly IProjectTemplateEntry[] = [...WORKBENCH_ADDED_SLOTS]
  .map((name) => ({ kind: 'pages' as const, name, locked: true }));

/** Carry the editor release into the same seed transaction as the authenticated template. */
export function workbenchOrigin(entity: Pick<IProjectTemplateEntity, 'kind' | 'name' | 'locked'>, document: unknown): IContentPaletteOrigin | undefined {
  if (entity.kind !== 'pages' || !entity.locked || !WORKBENCH_EDITOR_SLOTS.has(entity.name)) return undefined;
  const { reference, pattern } = document as { reference?: string; pattern?: string };
  const root = reference ? parseBlueprintRef(reference) : null;
  if (root?.pkg !== '@mosetta/editor' || root.facet !== 'component' || root.tile !== 'page'
    || WORKBENCH_EDITOR_SLOTS.get(entity.name) !== pattern || !/^\d+\.\d+\.\d+$/.test(root.version)) return undefined;
  return { palette: root.pkg, version: root.version, entry: entity.name };
}
