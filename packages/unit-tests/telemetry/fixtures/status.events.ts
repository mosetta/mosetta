import { TelemetrySchemaValidator } from '@mosetta/telemetry/schema';

export const telemetryEvents = TelemetrySchemaValidator.defineEvents([TelemetrySchemaValidator.defineEvent({
  name: 'status.checked',
  stage: 'client',
  fields: {
    tab: { type: 'enum', values: ['health', 'errors'] as const, required: true },
    hasPipe: { type: 'boolean' },
  },
})]);
