import { TelemetrySchemaValidator } from '@mosetta/telemetry/schema';

export const telemetryQueryRunEvent = TelemetrySchemaValidator.defineEvent({
  name: 'telemetry.query.run',
  stage: 'client',
  description: 'Editor executed a telemetry filter or pipe query from the workbench bar.',
  fields: {
    tab: {
      type: 'enum',
      values: ['pipeline', 'events', 'metrics', 'catalog'] as const,
      required: true,
      description: 'Active telemetry workbench view.',
    },
    timeRange: {
      type: 'string',
      description: 'Effective time range parsed from the query (e.g. 30m, 1h, 24h, 7d, 30d, all, custom).',
    },
    hasPipe: {
      type: 'boolean',
      description: 'Whether the query included an aggregation pipe.',
    },
  },
});

export const telemetryEvents = TelemetrySchemaValidator.defineEvents([telemetryQueryRunEvent]);
