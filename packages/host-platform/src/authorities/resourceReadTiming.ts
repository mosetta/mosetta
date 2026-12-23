import { RequestTrace, TraceIdGenerator } from '@mosetta/telemetry-core';
import type { ISqlDatabase, ISqlStatement } from '@mosetta/tenancy';
import type { IListTrace } from '../bridges/internalProps';
import { hostWorkbenchActionPhase } from '../host/workbenchEvents';
import type { IRootResourceRuntimeConfig } from './resourceRuntime';

type TMeasure = <T>(label: string, work: () => Promise<T>, counts?: {
  indexChecks: number; notModified: number; groupedChecks?: number; connection?: 'leased' | 'independent';
}) => Promise<T>;

/** Only the trusted host binding supplies correlation. Never copy a request or arbitrary props to a trace. */
export function listTraceOf(value: unknown): IListTrace | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { traceId, host, startedAt } = value as Partial<IListTrace>;
  if (typeof traceId !== 'string' || traceId.length !== 36 || TraceIdGenerator.traceTimestampMs(traceId) === null
    || typeof host !== 'string' || !/^[a-zA-Z0-9.:[\]-]{1,260}$/.test(host)
    || typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt) || startedAt < 0) return undefined;
  return { traceId, host, startedAt };
}

// Classify only statements in the trusted content read path. Never export text, argument values or errors.
function sqlPhase(sql: string): string {
  if (sql.includes('json_each(i.intent) e')) return 'sql.access';
  if (sql.includes('FROM project_resource_catalogues c JOIN projects p')) return 'sql.catalogueCheck';
  if (sql.includes('UPDATE project_resource_catalogues')) return 'sql.catalogue';
  if (sql.includes('JOIN project_resource_catalogues')) return 'sql.source';
  if (sql.includes('FROM project_access_versions')) return 'sql.roles';
  if (sql.includes('FROM identity_sessions')) return 'sql.session';
  if (sql.includes('AS version_map') && sql.includes('AS draft_list')) return 'sql.list';
  if (sql.includes('FROM project_content_versions')) return 'sql.versions';
  if (sql.includes('FROM project_content_drafts')) return 'sql.drafts';
  if (sql.includes('FROM project_content_entities')) return 'sql.entities';
  return 'sql.other';
}

/** Time the application-visible SQL call, including the driver and its queue. A transaction stays one call. */
function measuredDatabase(db: ISqlDatabase, measure: TMeasure): ISqlDatabase {
  const native = new WeakMap<ISqlStatement, ISqlStatement>();
  function wrap(statement: ISqlStatement, label: string): ISqlStatement {
    const wrapped: ISqlStatement = {
      bind: (...args) => wrap(statement.bind(...args), label),
      first: <T>() => measure(label, () => statement.first<T>()),
      all: <T>() => measure(label, () => statement.all<T>()),
      run: () => measure(label, () => statement.run()),
    };
    native.set(wrapped, statement);
    return wrapped;
  }
  return {
    prepare: (sql) => wrap(db.prepare(sql), sqlPhase(sql)),
    batch: (statements) => measure('sql.batch', () => db.batch(statements.map((s) => native.get(s) ?? s))),
  };
}

/** Time admission separately, including rejected waits that never reach SQL. */
export function readAdmissionTimer(
  config: IRootResourceRuntimeConfig,
  context: { readonly projectId: string; readonly listTrace?: IListTrace },
  stage: 'bind' | 'read',
): ((connection: 'leased' | 'independent' | 'rejected') => void) | undefined {
  const correlation = listTraceOf(context.listTrace);
  const sink = config.telemetry?.sink;
  if (!correlation || !sink) return undefined;
  const { traceId, host, startedAt } = correlation;
  const offsetMs = Math.max(0, Date.now() - startedAt);
  const start = performance.now();
  let emitted = false;
  return connection => {
    if (emitted) return;
    emitted = true;
    try {
      const durationMs = Math.max(0, performance.now() - start);
      const trace = new RequestTrace({ projectId: context.projectId, traceId, host, stage: 'action' }, startedAt);
      trace.handle().emit(hostWorkbenchActionPhase, {
        actionName: 'listPages', phase: stage + '.admission', offsetMs, connection,
      }, { durationMs });
      trace.finish(sink);
    } catch {
      // safe: admission and authorization must not depend on the telemetry sink.
    }
  };
}

export async function withReadTimings<T>(
  ...args: [
    config: IRootResourceRuntimeConfig,
    context: { readonly projectId: string; readonly listTrace?: IListTrace },
    stage: 'bind' | 'read',
    run: (config: IRootResourceRuntimeConfig) => Promise<T>,
    connection?: 'leased' | 'independent',
  ]
): Promise<T> {
  const [config, context, stage, run, connection] = args;
  const correlation = listTraceOf(context.listTrace);
  const sink = config.telemetry?.sink;
  if (!correlation || !sink) return run(config);
  const { traceId, host, startedAt } = correlation;
  const trace = new RequestTrace({ projectId: context.projectId, traceId, host, stage: 'action' }, startedAt);
  const handle = trace.handle();
  let remaining = 24;
  const measure: TMeasure = async (label, work, counts) => {
    if (remaining-- <= 0) return work();
    const offsetMs = Math.max(0, Date.now() - startedAt);
    const start = performance.now();
    try {
      return await work();
    } finally {
      try {
        handle.emit(hostWorkbenchActionPhase, {
          actionName: 'listPages', phase: stage + '.' + label, offsetMs, ...counts,
        }, { durationMs: Math.max(0, performance.now() - start) });
      } catch {
        // safe: diagnostics cannot mask a read failure or affect the authorization decision.
      }
    }
  };
  try {
    return await run({
      ...config,
      database: measuredDatabase(config.database, measure),
      permissions: {
        read: (...params) => config.permissions.read(...params),
        snapshot: (providers, disabled, fresh) => {
          const counts = { indexChecks: 0, notModified: 0, groupedChecks: 0, ...(connection ? { connection } : {}) };
          return measure('permissions', () => config.permissions.snapshot(providers, disabled, fresh, (status, grouped) => {
            counts.indexChecks++;
            if (grouped) counts.groupedChecks++;
            else if (status === 304) counts.notModified++;
          }), counts);
        },
      },
    });
  } finally {
    // Share the host sink. The enclosing action flushes the batch at the end of the request.
    try {
      trace.finish(sink);
    } catch {
      // safe: no telemetry transport failure may affect a data response.
    }
  }
}
