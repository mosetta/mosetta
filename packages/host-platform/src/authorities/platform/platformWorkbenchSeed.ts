import { parseBlueprintRef } from '@mosetta/core/naming';
import { IdentityError } from '@mosetta/identity';
import { WorkbenchScaffold } from '@mosetta/scaffold/workbench';
import type { IScaffoldWorkbenchPage } from '@mosetta/scaffold/workbench';
import type { IProjectTemplateEntry } from '@mosetta/tenancy';
import type { IProjectTemplateSnapshot } from './platformTemplate';

interface IWorkbenchTemplate {
  readonly configurationId: string;
  readonly templateEntities: readonly IProjectTemplateEntry[];
}

function isLockedPage(entry: IProjectTemplateEntry, name: string): boolean {
  return entry.kind === 'pages' && entry.name === name && entry.locked === true;
}

export function usesScaffoldWorkbench(template: IWorkbenchTemplate): boolean {
  return template.configurationId === 'mosetta-template-v1'
    && template.templateEntities.some((entry) => isLockedPage(entry, 'workbench'))
    && template.templateEntities.some((entry) => isLockedPage(entry, 'workbenchEditor'));
}

// Optional applications supply their own locked pages after installation.
const OMITTED_TEMPLATE_PAGES = new Set([
  'workbench', 'workbenchTelemetry', 'workbenchTelemetryEvents', 'workbenchTelemetryMetrics', 'workbenchTelemetryCatalog',
]);

export function workbenchTemplateEntries(template: IWorkbenchTemplate): readonly IProjectTemplateEntry[] {
  return usesScaffoldWorkbench(template)
    ? template.templateEntities.filter((entry) => !(entry.kind === 'pages' && entry.locked && OMITTED_TEMPLATE_PAGES.has(entry.name)))
    : template.templateEntities;
}

/** The template's authenticated editor route pins the common Workbench palette version. */
export function scaffoldWorkbenchSeed(snapshot: IProjectTemplateSnapshot): IScaffoldWorkbenchPage {
  const editor = snapshot.entities.find((entry) => isLockedPage(entry, 'workbenchEditor'));
  const document = editor?.document as { readonly reference?: string } | undefined;
  const root = document?.reference ? parseBlueprintRef(document.reference) : null;
  if (root?.pkg !== '@mosetta/editor' || root.facet !== 'component' || root.tile !== 'page' || !/^\d+\.\d+\.\d+$/.test(root.version)) {
    throw new IdentityError('INVALID_CONFIG');
  }
  return new WorkbenchScaffold().buildPageDeclaration(root.version);
}
