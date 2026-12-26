import { parseTileId } from '@mosetta/core/naming';
import { ProjectAccess } from '@mosetta/server-action/access';
import { HostContextCodec, IDENTITY_HEADER } from '@mosetta/server-action/core';
import type { IExecutionTarget, IFactoryTelemetry } from '@mosetta/server/factoryGate';
import { splitPath } from '@mosetta/server/routes';
import { PRIMARY_TILE_HOST } from '@mosetta/stores';
import { isTrustedSystemPaletteSource } from '../palettes/systemPaletteOwners';
import { RequestTrace, TRACE_ID_HEADER, TraceIdGenerator } from '@mosetta/telemetry-core';
import {
  hostWorkbenchActionEnd,
  hostWorkbenchActionPhase,
  hostWorkbenchActionStart,
  hostWorkbenchPageEnd,
} from './workbenchEvents';
import { isEditingSurface } from './gateKeeper';
import type { IHostConfig, IHostTelemetry } from './hostConfigTypes';
import { asShared } from './hostPreviewDoors';
import { flushHostTrace } from './traceDelivery';
import { runnerPhases, workerDecision } from './hostTelemetry';
import type { IHostRequestTraceSession } from './hostTelemetry';

const ACTION_PREFIX = '/api/server-action/';
const TRACKED_ACTIONS = new Map([
  ['@mosetta/editor/content', new Set(['listPages', 'paletteRoles'])],
  ['@mosetta/editor/memory', new Set(['readNotes', 'listResources', 'readJournal'])],
  ['@mosetta/platform/projects', new Set(['myAccount'])],
]);
const LIST_PHASES = new Set(['read', 'filter', 'total']);

export type TActionMeasure = (<T>(phase: string, operation: () => Promise<T>) => Promise<T>) & {
  readonly listTrace?: { readonly traceId: string; readonly startedAt: number; readonly host: string };
};

export const runUnmeasured: TActionMeasure = (_phase, operation) => operation();

function trackedAction(request: Request): { moduleId: string; actionName: string } | null {
  const { pathname } = new URL(request.url);
  if (request.method !== 'POST' || !pathname.startsWith(ACTION_PREFIX)) return null;
  const last = pathname.lastIndexOf('/');
  const moduleId = pathname.slice(ACTION_PREFIX.length, last);
  const actionName = pathname.slice(last + 1);
  const tile = parseTileId(moduleId);
  if (tile?.facet !== 'server' || tile.version === 'live') return null;
  return TRACKED_ACTIONS.get(`${tile.pkg}/${tile.tile}`)?.has(actionName) ? { moduleId, actionName } : null;
}

function editorPhaseOffset(event: { readonly ts?: string; readonly durationMs: number; readonly attrs?: Record<string, unknown> }, startedAt: number, now: number): number {
  const rawOffset = event.attrs?.offsetMs;
  if (typeof rawOffset === 'number' && Number.isFinite(rawOffset) && rawOffset >= 0) return rawOffset;
  const parsed = typeof event.ts === 'string' ? Date.parse(event.ts) : Number.NaN;
  const endMs = Number.isFinite(parsed) ? parsed : now;
  return Math.max(0, Math.round((Math.max(0, endMs - startedAt) - event.durationMs) * 100) / 100);
}

function isValidEditorListPhase(event: { readonly name: string; readonly durationMs: number; readonly attrs?: Record<string, unknown> }, seen: ReadonlySet<string>): string | null {
  const phase = event.attrs?.phase;
  if (event.name !== 'workbench.list.phase' || typeof phase !== 'string' || !LIST_PHASES.has(phase) || seen.has(phase)) return null;
  if (!Number.isFinite(event.durationMs) || event.durationMs < 0 || event.durationMs > 3_600_000) return null;
  return phase;
}

/** Request-local host trace. Only a routed action admitted with a real caller can publish it. */
export class HostActionTrace {
  private readonly trace: RequestTrace;

  private admitted = false;

  private runnerStartedAt: number | undefined;

  readonly factoryTelemetry?: IFactoryTelemetry;

  constructor(
    private readonly action: { readonly moduleId: string; readonly actionName: string },
    private readonly telemetry: IHostTelemetry,
    context: { readonly projectId: string; readonly host: string },
  ) {
    // Generate our own correlation ID and keep request query, actor and payload out of the envelope.
    this.trace = new RequestTrace({ ...context, stage: 'action' });
    this.trace.handle().emit(hostWorkbenchActionStart, { actionName: action.actionName });
    if (action.actionName === 'listPages') {
      // FactoryGate adds its own generic steps and route metadata. Keep those out of
      // the protected envelope and rebuild only the editor's bounded checkpoints.
      const seen = new Set<string>();
      this.factoryTelemetry = {
        onWorkerDecision: reason => {
          if (this.admitted) workerDecision(this.trace, 'action', reason);
        },
        trace: new RequestTrace({ ...context, traceId: this.trace.traceId, stage: 'action' }),
        projectId: context.projectId,
        emitEvents: (events) => {
          if (!this.admitted) return;
          const now = Date.now();
          for (const event of events) {
            const phase = isValidEditorListPhase(event, seen);
            if (!phase) continue;
            seen.add(phase);
            this.recordPhase(`editor.${phase}`, event.durationMs, editorPhaseOffset(event, this.trace.startedAt, now));
          }
        },
      };
    }
  }

  forTarget(target: IExecutionTarget): HostActionTrace | undefined {
    if (target.endpoint !== null || target.moduleId !== this.action.moduleId) return undefined;
    if (this.factoryTelemetry && (target.actionName !== 'listPages' || target.source.store !== 'provider-private'
      || !isTrustedSystemPaletteSource(target.source.provider ?? PRIMARY_TILE_HOST, '@mosetta/editor'))) return undefined;
    return this;
  }

  admit(inward: Request): void {
    const caller = HostContextCodec.parseCaller(inward.headers.get(IDENTITY_HEADER));
    if (typeof caller?.id !== 'string' || !caller.id) return;
    if (this.factoryTelemetry) {
      const policy = ProjectAccess.of(inward);
      const { host, projectId } = this.trace.currentContext;
      if (!host || !policy || policy.projectId !== projectId || !policy.any(caller, 'content.read')) return;
      const { traceId, startedAt } = this.trace;
      Object.assign(this.measure, { listTrace: Object.freeze({ traceId, startedAt, host }) });
    }
    this.admitted = this.action.actionName === 'myAccount' || (Array.isArray(caller.may) && caller.may.length > 0);
  }

  readonly measure: TActionMeasure = async (phase, operation) => {
    const start = Date.now();
    try {
      return await operation();
    } finally {
      this.recordPhase(phase, Math.max(0, Date.now() - start), Math.max(0, start - this.trace.startedAt));
    }
  };

  private recordPhase(phase: string, durationMs: number, offsetMs?: number): void {
    this.trace.handle().emit(hostWorkbenchActionPhase, {
      actionName: this.action.actionName, phase, ...(offsetMs === undefined ? {} : { offsetMs }),
    }, { durationMs });
  }

  markRunnerStart(): void {
    if (this.runnerStartedAt === undefined) this.runnerStartedAt = Date.now();
  }

  finish(response: Response, waitUntil?: (work: Promise<unknown>) => void): Response {
    if (!this.admitted) {
      // The factory adds the grant's ID even when the routed caller was anonymous.
      // Retain the usual error correlation but never expose a private success trace.
      if (!response.ok || response.headers.get(TRACE_ID_HEADER) !== this.trace.traceId) return response;
      const headers = new Headers(response.headers);
      headers.delete(TRACE_ID_HEADER);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    if (response.status === 401 || response.status === 403) return response;
    try {
      const now = Date.now();
      const bounds = {
        runnerStartOffsetMs: this.runnerStartedAt !== undefined ? Math.max(0, this.runnerStartedAt - this.trace.startedAt) : 0,
        runnerEndOffsetMs: Math.max(0, now - this.trace.startedAt),
      };
      runnerPhases(response, (phase, durationMs, offsetMs) => this.recordPhase(`runner.${phase}`, durationMs, offsetMs), bounds);
      this.trace.handle().emit(hostWorkbenchActionEnd, { actionName: this.action.actionName }, {
        durationMs: Math.max(0, now - this.trace.startedAt), statusCode: response.status,
      });
      this.trace.finish(this.telemetry.sink);
      const flushed = flushHostTrace(this.telemetry.sink)?.catch(() => undefined);
      if (flushed) waitUntil?.(flushed);
      const headers = new Headers(response.headers);
      headers.set(TRACE_ID_HEADER, this.trace.traceId);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    } catch {
      // safe: telemetry is best effort; a failing sink must not change the action response.
      return response;
    }
  }
}

/** Request-local trace for authorized editing-surface HTML diagnostics. */
export class HostWorkbenchTrace {
  private readonly trace: RequestTrace;

  private finished = false;

  readonly factoryTelemetry: IFactoryTelemetry;

  constructor(
    private readonly telemetry: IHostTelemetry,
    context: { readonly projectId: string; readonly host: string },
    startedAt: number,
  ) {
    // Keep URL, route, page names, actor metadata and FactoryGate's generic steps out of the envelope.
    this.trace = new RequestTrace({ ...context, stage: 'ssr' }, startedAt);
    this.factoryTelemetry = {
      onWorkerDecision: reason => {
        if (!this.finished) workerDecision(this.trace, 'ssr', reason);
      },
      trace: new RequestTrace({ ...context, traceId: this.trace.traceId, stage: 'ssr' }, startedAt),
      projectId: context.projectId,
    };
  }

  finish(response: Response, waitUntil?: (work: Promise<unknown>) => void): Response {
    if (this.finished) return response;
    this.finished = true;
    if (response.status === 401 || response.status === 403) {
      if (response.headers.get(TRACE_ID_HEADER) !== this.trace.traceId) return response;
      const headers = new Headers(response.headers);
      headers.delete(TRACE_ID_HEADER);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    try {
      const level = response.status >= 500 ? 'error' : response.status >= 400 ? 'warn' : 'info';
      this.trace.handle().emit(hostWorkbenchPageEnd, {}, {
        durationMs: Math.max(0, Date.now() - this.trace.startedAt),
        statusCode: response.status,
        level,
      });
      this.trace.finish(this.telemetry.sink);
      const flushed = flushHostTrace(this.telemetry.sink)?.catch(() => undefined);
      if (flushed) waitUntil?.(flushed);
      if (response.headers.get(TRACE_ID_HEADER) === this.trace.traceId) return response;
      const headers = new Headers(response.headers);
      headers.set(TRACE_ID_HEADER, this.trace.traceId);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    } catch {
      // safe: telemetry is best effort; a failing sink must not change the workbench response.
      return response;
    }
  }
}

export function startHostActionTrace(request: Request, config: IHostConfig): HostActionTrace | undefined {
  if (!config.telemetry || !config.projectId) return undefined;
  const action = trackedAction(request);
  if (action) return new HostActionTrace(action, config.telemetry, {
    projectId: config.projectId, host: new URL(request.url).host,
  });
  return undefined;
}

export function startHostWorkbenchTrace(
  request: Request,
  config: IHostConfig,
  options: { readonly startedAt: number; readonly admittedProjectId?: string },
): HostWorkbenchTrace | undefined {
  const { startedAt, admittedProjectId } = options;
  if (!config.telemetry || !config.projectId || request.method !== 'GET') return undefined;
  const url = new URL(request.url);
  if (!isEditingSurface(url, config)) return undefined;
  const base = config.editPages?.[0];
  if (!base) return undefined;
  const normalizedBase = `/${splitPath(base).join('/')}`;
  const path = `/${splitPath(url.pathname).join('/')}`;
  if (path !== normalizedBase && path !== `${normalizedBase}/pages`) return undefined;
  if (admittedProjectId !== config.projectId) return undefined;
  return new HostWorkbenchTrace(config.telemetry, { projectId: config.projectId, host: url.host }, startedAt);
}

export function finishRunnerResponse(
  response: Response,
  traceSession: IHostRequestTraceSession,
  options: {
    readonly actionTrace?: HostActionTrace;
    readonly workbenchTrace?: HostWorkbenchTrace;
    readonly waitUntil?: (work: Promise<unknown>) => void;
    readonly shared: boolean;
  },
): Response {
  const measured = (options.actionTrace ?? options.workbenchTrace)?.finish(response, options.waitUntil) ?? response;
  const answered = options.shared ? asShared(measured) : measured;
  traceSession.finish(answered.status, answered);
  const traceId = traceSession.trace?.traceId
    ?? (answered.status >= 400 ? TraceIdGenerator.newTraceId() : undefined);
  if (!traceId || answered.headers.has(TRACE_ID_HEADER)) return answered;
  const headers = new Headers(answered.headers);
  headers.set(TRACE_ID_HEADER, traceId);
  return new Response(answered.body, { status: answered.status, statusText: answered.statusText, headers });
}
