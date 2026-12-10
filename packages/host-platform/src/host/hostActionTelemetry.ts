import { parseTileId } from '@mosetta/core/naming';
import { HostContextCodec, IDENTITY_HEADER } from '@mosetta/server-action/core';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import { RequestTrace, TRACE_ID_HEADER, TraceIdGenerator } from '@mosetta/telemetry';
import {
  hostWorkbenchActionEnd,
  hostWorkbenchActionPhase,
  hostWorkbenchActionStart,
} from '@mosetta/telemetry/schema';
import type { IHostConfig, IHostTelemetry } from './hostConfigTypes';
import { asShared } from './hostPreviewDoors';
import type { IHostRequestTraceSession } from './hostTelemetry';

const ACTION_PREFIX = '/api/server-action/';
const TRACKED_ACTIONS = new Map([
  ['@mosetta/editor/content', new Set(['listPages', 'paletteRoles'])],
  ['@mosetta/editor/memory', new Set(['readNotes', 'listResources', 'readJournal'])],
  ['@mosetta/cabinet/projects', new Set(['myAccount'])],
]);
const RUNNER_PHASES = new Set(['epoch', 'generation', 'icon', 'block', 'catalog', 'route', 'compose', 'render']);

export type TActionMeasure = <T>(phase: string, operation: () => Promise<T>) => Promise<T>;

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

/** Request-local host trace. Only a routed action admitted with a real caller can publish it. */
export class HostActionTrace {
  private readonly trace: RequestTrace;

  private admitted = false;

  constructor(
    private readonly action: { readonly moduleId: string; readonly actionName: string },
    private readonly telemetry: IHostTelemetry,
    context: { readonly projectId: string; readonly host: string },
  ) {
    // Generate our own correlation ID and keep request query, actor and payload out of the envelope.
    this.trace = new RequestTrace({ ...context, stage: 'action' });
    this.trace.handle().emit(hostWorkbenchActionStart, { actionName: action.actionName });
  }

  forTarget(target: IExecutionTarget): HostActionTrace | undefined {
    return target.endpoint === null && target.moduleId === this.action.moduleId ? this : undefined;
  }

  admit(inward: Request): void {
    const caller = HostContextCodec.parseCaller(inward.headers.get(IDENTITY_HEADER));
    if (typeof caller?.id !== 'string' || !caller.id) return;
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

  private recordRunner(response: Response): void {
    const header = response.headers.get('server-timing');
    if (!header || header.length > 4096) return;
    for (const match of header.matchAll(/(?:^|,)\s*([a-z]+);dur=(\d+)(?:;desc="[^"]*")?(?=,|$)/g)) {
      const duration = Number(match[2]);
      if (RUNNER_PHASES.has(match[1]) && Number.isSafeInteger(duration)) this.recordPhase(`runner.${match[1]}`, duration);
    }
  }

  finish(response: Response, waitUntil?: (work: Promise<unknown>) => void): Response {
    if (!this.admitted) return response;
    try {
      this.recordRunner(response);
      this.trace.handle().emit(hostWorkbenchActionEnd, { actionName: this.action.actionName }, {
        durationMs: Math.max(0, Date.now() - this.trace.startedAt), statusCode: response.status,
      });
      this.trace.finish(this.telemetry.sink);
      const flushed = this.telemetry.sink.flush?.().catch(() => undefined);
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

export function startHostActionTrace(request: Request, config: IHostConfig): HostActionTrace | undefined {
  if (!config.telemetry || !config.projectId) return undefined;
  const action = trackedAction(request);
  if (action) return new HostActionTrace(action, config.telemetry, {
    projectId: config.projectId, host: new URL(request.url).host,
  });
  return undefined;
}

export function finishRunnerResponse(
  response: Response,
  traceSession: IHostRequestTraceSession,
  options: { readonly actionTrace?: HostActionTrace; readonly waitUntil?: (work: Promise<unknown>) => void; readonly shared: boolean },
): Response {
  const measured = options.actionTrace?.finish(response, options.waitUntil) ?? response;
  const answered = options.shared ? asShared(measured) : measured;
  traceSession.finish(answered.status);
  const traceId = traceSession.trace?.traceId
    ?? (answered.status >= 400 ? TraceIdGenerator.newTraceId() : undefined);
  if (!traceId || answered.headers.has(TRACE_ID_HEADER)) return answered;
  const headers = new Headers(answered.headers);
  headers.set(TRACE_ID_HEADER, traceId);
  return new Response(answered.body, { status: answered.status, statusText: answered.statusText, headers });
}
