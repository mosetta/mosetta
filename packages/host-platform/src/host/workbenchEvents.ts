import { TelemetrySchemaValidator } from '@mosetta/telemetry-core';

const workbenchActionName = { type: 'string', required: true } as const;

export const hostWorkbenchActionStart = TelemetrySchemaValidator.defineEvent({
  name: 'workbench.action.start',
  stage: 'action',
  description: 'Start of a measured authenticated Workbench server action at the site host.',
  fields: { actionName: workbenchActionName },
});

export const hostWorkbenchActionPhase = TelemetrySchemaValidator.defineEvent({
  name: 'workbench.action.phase',
  stage: 'action',
  description: 'Elapsed time for a Workbench action phase. Phases may overlap.',
  fields: {
    actionName: workbenchActionName,
    phase: { type: 'string', required: true },
    indexChecks: { type: 'number', description: 'Completed catalogue index responses.' },
    groupedChecks: { type: 'number', description: 'Index versions confirmed together by the primary store.' },
    notModified: { type: 'number', description: 'Catalogue index responses with HTTP 304.' },
    connection: { type: 'string', description: 'Registry connection mode for this operation.' },
    offsetMs: { type: 'number', description: 'Milliseconds from action start. Absent for duration-only runner measurements.' },
  },
});

export const hostWorkbenchActionEnd = TelemetrySchemaValidator.defineEvent({
  name: 'workbench.action.end',
  stage: 'action',
  description: 'Workbench action response at the site host, with HTTP status and total elapsed time.',
  fields: { actionName: workbenchActionName },
});

export const hostWorkbenchPageEnd = TelemetrySchemaValidator.defineEvent({
  name: 'workbench.page.end',
  stage: 'ssr',
  description: 'Workbench HTML response at the site host, with HTTP status and total elapsed time.',
  fields: {},
});
