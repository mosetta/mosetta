import type { IClickHouseAggregatePlan } from './queryTypes';
import type {
  IPipelineEdge,
  IPipelineResult,
  IPipelineStageNode,
  ISymbolicatedStack,
  ISymbolicatedStackRecord,
  ITelemetryEvent,
  IUnsymbolicatedStack,
  TSymbolicationStatus,
  TTelemetryAttrs,
  TTelemetryKind,
  TTelemetryLevel,
  TTelemetryStage,
} from './types';

export interface IClickHouseRow {
  readonly ts: string;
  readonly project_id: string;
  readonly trace_id: string;
  readonly span_id: string;
  readonly parent_span_id: string;
  readonly visitor_hash: string;
  readonly kind: string;
  readonly level: string;
  readonly name: string;
  readonly stage: string;
  readonly host: string;
  readonly route: string;
  readonly page_id: string;
  readonly path: string;
  readonly tile_brand: string;
  readonly tile_name: string;
  readonly tile_version: string;
  readonly tile_side: string;
  readonly node_id: string;
  readonly status_code: number;
  readonly duration_ms: number;
  readonly error_fingerprint: string;
  readonly message: string;
  readonly attrs_str?: Record<string, string>;
  readonly attrs_num?: Record<string, number | string>;
  readonly stack_hash?: string | number;
}

export interface IClickHouseSymbolicatedRow {
  readonly stack_hash: string | number;
  readonly resolved_stack: string;
  readonly top_file: string;
  readonly top_line: number | string;
  readonly top_col: number | string;
  readonly top_function: string;
  readonly status: string;
  readonly symbolicated_at: string;
}

export interface IClickHouseUnsymbolicatedRow {
  readonly project_id: string;
  readonly stack_hash: string | number;
  readonly tile_brand: string;
  readonly tile_name: string;
  readonly tile_version: string;
  readonly tile_side: string;
  readonly raw_stack: string;
}

export interface IClickHousePipelineSummaryRow {
  readonly root_traces: string | number;
  readonly root_visitors: string | number;
  readonly total_events: string | number;
  readonly total_errors: string | number;
}

export interface IClickHousePipelineStageRow {
  readonly name: string;
  readonly stage: string;
  readonly traces: string | number;
  readonly visitors: string | number;
  readonly events: string | number;
  readonly errors: string | number;
  readonly p50_ms: string | number;
  readonly p95_ms: string | number;
}

export interface IClickHousePipelineEdgeRow {
  readonly from_name: string;
  readonly to_name: string;
  readonly traces: string | number;
  readonly errors: string | number;
}

export interface IClickHousePipelineRows {
  readonly summaryRows: readonly IClickHousePipelineSummaryRow[];
  readonly stageRows: readonly IClickHousePipelineStageRow[];
  readonly edgeRows: readonly IClickHousePipelineEdgeRow[];
  readonly routeRows: readonly { readonly route: string }[];
}

function decodeRowAttrs(row: IClickHouseRow): TTelemetryAttrs {
  const attrs: TTelemetryAttrs = {};
  if (row.attrs_str && typeof row.attrs_str === 'object') {
    for (const [k, v] of Object.entries(row.attrs_str)) {
      if (v === 'true') attrs[k] = true;
      else if (v === 'false') attrs[k] = false;
      else attrs[k] = String(v);
    }
  }
  if (row.attrs_num && typeof row.attrs_num === 'object') {
    for (const [k, v] of Object.entries(row.attrs_num)) {
      const n = Number(v);
      if (Number.isFinite(n)) attrs[k] = n;
    }
  }
  return attrs;
}

function normalizeRowTimestamp(ts: string): string {
  if (ts.includes('T')) return ts.endsWith('Z') ? ts : `${ts}Z`;
  return `${ts.replace(' ', 'T')}Z`;
}

/** Converts between canonical telemetry domain models and ClickHouse JSONEachRow wire rows. */
export class ClickHouseRowMapper {
  static toRow(ev: ITelemetryEvent): Record<string, unknown> {
    const attrsStr: Record<string, string> = {};
    const attrsNum: Record<string, number> = {};
    for (const [k, v] of Object.entries(ev.attrs)) {
      if (v === null || v === undefined) continue;
      if (typeof v === 'number' && Number.isFinite(v)) {
        attrsNum[k] = v;
      } else {
        attrsStr[k] = String(v);
      }
    }
    return {
      ts: ev.ts.replace('T', ' ').replace('Z', ''),
      project_id: ev.projectId,
      trace_id: ev.traceId,
      span_id: ev.spanId ?? '',
      parent_span_id: ev.parentSpanId ?? '',
      visitor_hash: ev.visitorHash,
      kind: ev.kind,
      level: ev.level,
      name: ev.name,
      stage: ev.stage,
      host: ev.host,
      route: ev.route,
      page_id: ev.pageId,
      path: ev.path,
      tile_brand: ev.tileBrand,
      tile_name: ev.tileName,
      tile_version: ev.tileVersion,
      tile_side: ev.tileSide,
      node_id: ev.nodeId,
      status_code: ev.statusCode,
      duration_ms: ev.durationMs,
      error_fingerprint: ev.errorFingerprint,
      message: ev.message,
      attrs_str: attrsStr,
      attrs_num: attrsNum,
    };
  }

  static fromRow(row: IClickHouseRow): ITelemetryEvent {
    return {
      ts: normalizeRowTimestamp(row.ts),
      projectId: row.project_id,
      traceId: row.trace_id,
      ...(row.span_id ? { spanId: row.span_id } : {}),
      ...(row.parent_span_id ? { parentSpanId: row.parent_span_id } : {}),
      visitorHash: row.visitor_hash,
      kind: (row.kind || 'event') as TTelemetryKind,
      level: (row.level || 'info') as TTelemetryLevel,
      name: row.name,
      stage: (row.stage || 'worker') as TTelemetryStage,
      host: row.host,
      route: row.route,
      pageId: row.page_id,
      path: row.path,
      tileBrand: row.tile_brand,
      tileName: row.tile_name,
      tileVersion: row.tile_version,
      tileSide: row.tile_side,
      nodeId: row.node_id,
      statusCode: Number(row.status_code ?? 0),
      durationMs: Number(row.duration_ms ?? 0),
      errorFingerprint: row.error_fingerprint,
      message: row.message,
      attrs: decodeRowAttrs(row),
      ...(row.stack_hash !== undefined && String(row.stack_hash) !== '' && String(row.stack_hash) !== '0'
        ? { stackHash: String(row.stack_hash) }
        : {}),
    };
  }

  static symbolicatedToRow(rec: ISymbolicatedStackRecord): Record<string, unknown> {
    const ts = (rec.symbolicatedAt ?? new Date().toISOString()).replace('T', ' ').replace('Z', '');
    return {
      project_id: rec.projectId,
      stack_hash: rec.stackHash,
      tile_brand: rec.tileBrand,
      tile_name: rec.tileName,
      tile_version: rec.tileVersion,
      tile_side: rec.tileSide,
      resolved_stack: rec.resolvedStack,
      top_file: rec.topFile,
      top_line: Math.max(0, Math.trunc(rec.topLine)),
      top_col: Math.max(0, Math.trunc(rec.topCol)),
      top_function: rec.topFunction,
      status: rec.status,
      symbolicated_at: ts,
    };
  }

  static symbolicatedFromRow(row: IClickHouseSymbolicatedRow): ISymbolicatedStack {
    return {
      stackHash: String(row.stack_hash),
      resolvedStack: row.resolved_stack ?? '',
      topFile: row.top_file ?? '',
      topLine: Number(row.top_line ?? 0),
      topCol: Number(row.top_col ?? 0),
      topFunction: row.top_function ?? '',
      status: (row.status || 'missing_map') as TSymbolicationStatus,
      symbolicatedAt: normalizeRowTimestamp(row.symbolicated_at ?? new Date().toISOString()),
    };
  }

  static unsymbolicatedFromRow(row: IClickHouseUnsymbolicatedRow): IUnsymbolicatedStack {
    return {
      projectId: row.project_id,
      stackHash: String(row.stack_hash),
      tileBrand: row.tile_brand ?? '',
      tileName: row.tile_name ?? '',
      tileVersion: row.tile_version ?? '',
      tileSide: row.tile_side ?? '',
      rawStack: row.raw_stack ?? '',
    };
  }

  static toPipelineResult(data: IClickHousePipelineRows): IPipelineResult {
    const summary = data.summaryRows[0];
    const rootTraces = Number(summary?.root_traces ?? 0);
    const nodes: IPipelineStageNode[] = data.stageRows.map((row) => {
      const traces = Number(row.traces ?? 0);
      return {
        name: row.name,
        stage: (row.stage || 'worker') as TTelemetryStage,
        traces,
        visitors: Number(row.visitors ?? 0),
        events: Number(row.events ?? 0),
        errors: Number(row.errors ?? 0),
        p50Ms: Math.round(Number(row.p50_ms ?? 0) * 100) / 100,
        p95Ms: Math.round(Number(row.p95_ms ?? 0) * 100) / 100,
        shareOfRoot: rootTraces > 0 ? Math.round((traces / rootTraces) * 1000) / 10 : 0,
      };
    });
    const edges: IPipelineEdge[] = data.edgeRows.map((row) => ({
      from: row.from_name,
      to: row.to_name,
      traces: Number(row.traces ?? 0),
      errors: Number(row.errors ?? 0),
    }));
    return {
      rootTraces,
      rootVisitors: Number(summary?.root_visitors ?? 0),
      totalEvents: Number(summary?.total_events ?? 0),
      totalErrors: Number(summary?.total_errors ?? 0),
      routes: data.routeRows.map((r) => r.route),
      nodes,
      edges,
    };
  }

  static toAggregateRows(
    plan: IClickHouseAggregatePlan,
    rawRows: readonly Record<string, unknown>[],
  ): Array<Record<string, string | number>> {
    const metricKeys = new Set(plan.columns.filter((c) => c.role === 'metric').map((c) => c.key));
    return rawRows.map((rawRow) => {
      const out: Record<string, string | number> = {};
      for (const [sqlAlias, colKey] of plan.sqlAliasToColumnKey.entries()) {
        const val = rawRow[sqlAlias];
        if (metricKeys.has(colKey)) {
          const num = Number(val ?? 0);
          out[colKey] = Number.isFinite(num) ? num : 0;
        } else {
          out[colKey] = typeof val === 'string'
            ? val
            : typeof val === 'number' || typeof val === 'boolean'
              ? String(val)
              : '';
        }
      }
      return out;
    });
  }
}
