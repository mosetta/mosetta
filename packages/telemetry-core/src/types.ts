import type { TelemetryEventToken } from './schemaValidator';
import type { TTelemetryFieldsDef, TTelemetryPayloadOf } from './schemaTypes';

export type TTelemetryKind = 'event' | 'log' | 'metric' | 'error';

export type TTelemetryLevel = 'debug' | 'info' | 'warn' | 'error';

export type TTelemetryStage = 'edge' | 'gate' | 'route' | 'ssr' | 'action' | 'client' | 'worker';

export type TTelemetryAttrValue = string | number | boolean | null;

export type TTelemetryAttrs = Record<string, TTelemetryAttrValue>;

export interface ITelemetryTileContext {
  readonly brand?: string;
  readonly name?: string;
  readonly version?: string;
  readonly side?: string;
  readonly nodeId?: string;
}

export interface ITelemetryContext {
  readonly projectId?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly visitorHash?: string;
  readonly host?: string;
  readonly path?: string;
  readonly route?: string;
  readonly pageId?: string;
  readonly stage?: TTelemetryStage;
  readonly tile?: ITelemetryTileContext;
  /** Attrs every event of this scope carries; the event's own attrs win. For request-scoped facts only. */
  readonly attrs?: Readonly<TTelemetryAttrs>;
}

export interface ITelemetryEvent {
  readonly ts: string;
  readonly projectId: string;
  readonly traceId: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly visitorHash: string;
  readonly kind: TTelemetryKind;
  readonly level: TTelemetryLevel;
  readonly name: string;
  readonly stage: TTelemetryStage;
  readonly host: string;
  readonly route: string;
  readonly pageId: string;
  readonly path: string;
  readonly tileBrand: string;
  readonly tileName: string;
  readonly tileVersion: string;
  readonly tileSide: string;
  readonly nodeId: string;
  readonly statusCode: number;
  readonly durationMs: number;
  readonly errorFingerprint: string;
  readonly message: string;
  readonly attrs: TTelemetryAttrs;
}

export interface ITelemetryEventInput {
  readonly ts?: string | number;
  readonly projectId?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly visitorHash?: string;
  readonly kind?: TTelemetryKind;
  readonly level?: TTelemetryLevel;
  readonly name: string;
  readonly stage?: TTelemetryStage;
  readonly host?: string;
  readonly route?: string;
  readonly pageId?: string;
  readonly path?: string;
  readonly tileBrand?: string;
  readonly tileName?: string;
  readonly tileVersion?: string;
  readonly tileSide?: string;
  readonly nodeId?: string;
  readonly statusCode?: number;
  readonly durationMs?: number;
  readonly errorFingerprint?: string;
  readonly message?: string;
  readonly attrs?: Record<string, unknown>;
}

/** Public telemetry handle exposed to tile code on every side (component, script, editor, server, ssr). */
export interface ITelemetry {
  readonly traceId: string;
  /** Emit a schema-declared typed telemetry event token (validates and strips undeclared fields client/server-side). */
  emit<F extends TTelemetryFieldsDef>(
    token: TelemetryEventToken<F>,
    payload: TTelemetryPayloadOf<F>,
    extra?: Partial<ITelemetryEventInput>,
  ): void;
  event(name: string, attrs?: Record<string, unknown>, extra?: Partial<ITelemetryEventInput>): void;
  log(level: TTelemetryLevel, message: string, attrs?: Record<string, unknown>, name?: string): void;
  metric(name: string, value: number, attrs?: Record<string, unknown>): void;
  error(error: unknown, attrs?: Record<string, unknown>, name?: string): void;
  child(context: ITelemetryContext): ITelemetry;
  flush?(): Promise<void>;
}

/** Minimal fire-and-forget sink passed to hosts and FactoryGate. */
export interface ITelemetrySink {
  emit(events: readonly ITelemetryEvent[]): void;
  flush?(): Promise<void>;
}

export interface IIngestTokenPayload {
  readonly projectId: string;
  readonly traceId: string;
  readonly route?: string;
  readonly pageId?: string;
  readonly visitorHash?: string;
  /** The page's active branches when the token was issued, as JSON `{"<experiment id>":"<branch>"}`. */
  readonly experiments?: string;
  /** The token was issued for a QA visit that forces branches (`?__exp=`). */
  readonly experimentsPreview?: boolean;
  readonly exp: number;
}

export interface IClientTelemetryConfig {
  readonly ingestUrl: string;
  readonly ingestToken: string;
  readonly traceId: string;
  readonly projectId?: string;
  readonly route?: string;
  readonly pageId?: string;
  readonly host?: string;
  readonly path?: string;
}
