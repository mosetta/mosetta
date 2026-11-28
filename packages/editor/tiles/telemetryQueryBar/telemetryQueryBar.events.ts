import { defineTelemetryEvent, defineTelemetryEvents } from '@mosetta/telemetry/schema';

export const telemetryQueryRunEvent = defineTelemetryEvent({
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
    window: {
      type: 'enum',
      values: ['15m', '1h', '24h', '7d', 'all'] as const,
      required: true,
      description: 'Selected time window.',
    },
    hasPipe: {
      type: 'boolean',
      description: 'Whether the query included an aggregation pipe.',
    },
  },
});

export const telemetryEvents = defineTelemetryEvents([telemetryQueryRunEvent]);
