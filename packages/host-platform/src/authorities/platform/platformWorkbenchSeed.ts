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

const slots = new Map([
  ['workbenchMedia', '/workbench/media'],
  ['workbench', '/workbench/{...rest}'], ['workbenchList', '/workbench/{kind}'], ['workbenchEditor', '/workbench/{kind}/{name}'],
]);

/** Carry the editor release into the same seed transaction as the authenticated template. */
export function workbenchOrigin(entity: Pick<IProjectTemplateEntity, 'kind' | 'name' | 'locked'>, document: unknown): IContentPaletteOrigin | undefined {
  if (entity.kind !== 'pages' || !entity.locked || !slots.has(entity.name)) return undefined;
  const { reference, pattern } = document as { reference?: string; pattern?: string };
  const root = reference ? parseBlueprintRef(reference) : null;
  if (root?.pkg !== '@mosetta/editor' || root.facet !== 'component' || root.tile !== 'page'
    || slots.get(entity.name) !== pattern || !/^\d+\.\d+\.\d+$/.test(root.version)) return undefined;
  return { palette: root.pkg, version: root.version, entry: entity.name };
}
