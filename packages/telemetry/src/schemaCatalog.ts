import { TelemetrySanitizer } from './sanitize';
import type {
  IDescriptorWithTelemetry,
  IProjectTelemetryCatalog,
  ITelemetryCatalogGroup,
  ITelemetryEventSchema,
} from '@mosetta/telemetry-core';
import { TelemetrySchemaValidator } from '@mosetta/telemetry-core';

const hostRequestStart = TelemetrySchemaValidator.defineEvent({
  name: 'request.start',
  stage: 'edge',
  description: 'Incoming HTTP request entered the edge host.',
  fields: {
    method: { type: 'enum', values: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const },
  },
});

const hostRequestPassed = TelemetrySchemaValidator.defineEvent({
  name: 'request.passed',
  stage: 'gate',
  description: 'Request passed gatekeeper authentication and rate limits.',
  fields: {},
});

const hostRequestBlocked = TelemetrySchemaValidator.defineEvent({
  name: 'request.blocked',
  stage: 'gate',
  description: 'Request was rejected or redirected by gatekeeper.',
  fields: {},
});

const hostRequestRateLimited = TelemetrySchemaValidator.defineEvent({
  name: 'request.rate_limited',
  stage: 'gate',
  description: 'Request hit visitor rate limits.',
  fields: {},
});

const hostRouteMatched = TelemetrySchemaValidator.defineEvent({
  name: 'route.matched',
  stage: 'route',
  description: 'Site router matched the incoming URL to a published page or handler.',
  fields: {},
});

const hostSsrRender = TelemetrySchemaValidator.defineEvent({
  name: 'ssr.render',
  stage: 'ssr',
  description: 'Server-side rendered HTML response completed.',
  fields: {
    cache: { type: 'enum', values: ['hit', 'miss', 'bypass'] as const },
  },
});

const hostSsrError = TelemetrySchemaValidator.defineEvent({
  name: 'ssr.error',
  stage: 'ssr',
  kind: 'error',
  description: 'Server-side render threw an unhandled error.',
  fields: {
    errorName: { type: 'string' },
    errorCode: { type: 'string' },
  },
});

const hostActionCall = TelemetrySchemaValidator.defineEvent({
  name: 'action.call',
  stage: 'action',
  description: 'Server action invoked from a tile or HTTP endpoint.',
  fields: {
    action: { type: 'string' },
    actionPath: { type: 'string' },
  },
});

const hostActionOk = TelemetrySchemaValidator.defineEvent({
  name: 'action.ok',
  stage: 'action',
  description: 'Server action completed successfully.',
  fields: {
    action: { type: 'string' },
    actionName: { type: 'string' },
  },
});

const hostActionError = TelemetrySchemaValidator.defineEvent({
  name: 'action.error',
  stage: 'action',
  kind: 'error',
  description: 'Server action threw or returned an error.',
  fields: {
    action: { type: 'string' },
    actionName: { type: 'string' },
    errorName: { type: 'string' },
    errorCode: { type: 'string' },
  },
});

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
    offsetMs: { type: 'number', description: 'Milliseconds from action start. Absent for duration-only runner measurements.' },
  },
});

export const hostWorkbenchActionEnd = TelemetrySchemaValidator.defineEvent({
  name: 'workbench.action.end',
  stage: 'action',
  description: 'Workbench action response at the site host, with HTTP status and total elapsed time.',
  fields: { actionName: workbenchActionName },
});

const hostRequestEnd = TelemetrySchemaValidator.defineEvent({
  name: 'request.end',
  stage: 'edge',
  description: 'Edge host finished serving the HTTP response.',
  fields: {},
});

const hostClientHydrated = TelemetrySchemaValidator.defineEvent({
  name: 'client.hydrated',
  stage: 'client',
  description: 'Browser finished hydrating the page tree.',
  fields: {},
});

const hostClientError = TelemetrySchemaValidator.defineEvent({
  name: 'client.error',
  stage: 'client',
  kind: 'error',
  description: 'Unhandled browser or tile render error captured by error boundary.',
  fields: {
    errorName: { type: 'string' },
    errorCode: { type: 'string' },
    stack: { type: 'string' },
  },
});

const hostLazyLoaded = TelemetrySchemaValidator.defineEvent({
  name: 'lazy.loaded',
  stage: 'client',
  description: 'Lazy-loaded client tile finished loading on demand.',
  fields: {},
});

/** Built-in platform host events emitted automatically for every Mosetta site. */
export const HOST_TELEMETRY_EVENT_TOKENS = TelemetrySchemaValidator.defineEvents([
  hostRequestStart,
  hostRequestPassed,
  hostRequestBlocked,
  hostRequestRateLimited,
  hostRouteMatched,
  hostSsrRender,
  hostSsrError,
  hostActionCall,
  hostActionOk,
  hostActionError,
  hostWorkbenchActionStart,
  hostWorkbenchActionPhase,
  hostWorkbenchActionEnd,
  hostRequestEnd,
  hostClientHydrated,
  hostClientError,
  hostLazyLoaded,
]);

export const HOST_TELEMETRY_EVENTS: readonly ITelemetryEventSchema[] = HOST_TELEMETRY_EVENT_TOKENS.map((t) => t.schema);

interface IAddCatalogGroupInput {
  readonly seen: Set<string>;
  readonly key: string;
  readonly raw: readonly ITelemetryEventSchema[] | undefined;
  readonly brand: string;
  readonly tileName?: string;
  readonly version?: string;
}

/** Assembles project telemetry schema catalogs from built-in host events and palette descriptors. */
export class TelemetrySchemaCatalog {
  static build(
    projectId: string,
    descriptors: readonly IDescriptorWithTelemetry[],
  ): IProjectTelemetryCatalog {
    const groups: ITelemetryCatalogGroup[] = [
      { source: 'host', brand: 'mosetta-host', events: HOST_TELEMETRY_EVENTS },
    ];
    const byName = new Map<string, ITelemetryEventSchema>();
    for (const ev of HOST_TELEMETRY_EVENTS) byName.set(ev.name, ev);

    const seenPaletteLevel = new Set<string>();
    const seenTileGroup = new Set<string>();

    const addGroup = (input: IAddCatalogGroupInput): void => {
      if (!Array.isArray(input.raw) || input.raw.length === 0 || input.seen.has(input.key)) return;
      input.seen.add(input.key);
      const clean = TelemetrySchemaValidator.serializeEvents(input.raw);
      if (clean.length === 0) return;
      groups.push({
        source: 'palette',
        brand: input.brand,
        ...(input.tileName ? { tileName: input.tileName } : {}),
        ...(input.version ? { version: input.version } : {}),
        events: clean,
      });
      for (const ev of clean) byName.set(ev.name, ev);
    };

    for (const desc of descriptors) {
      const brand = desc.reference?.namespace || 'palette';
      const version = desc.reference?.version;
      const tileName = desc.reference?.name;
      addGroup({
        seen: seenPaletteLevel,
        key: `${brand}@${version ?? ''}`,
        raw: desc.paletteTelemetryEvents,
        brand,
        version,
      });
      addGroup({
        seen: seenTileGroup,
        key: `${brand}/${tileName ?? ''}@${version ?? ''}`,
        raw: desc.telemetryEvents,
        brand,
        tileName,
        version,
      });
    }

    const events = [...byName.values()];
    const schemaHash = TelemetrySanitizer.fnv1a32(JSON.stringify(events));
    return { projectId, schemaHash, groups, events };
  }
}
