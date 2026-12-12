import { TELEMETRY_PATH } from '@mosetta/host-platform/host';
import type { IActiveTelemetryAlert } from '@mosetta/telemetry/management';
import {
  QUERY_MAX_BATCH_SIZE,
  QUERY_MAX_LENGTH,
  quoteTelemetryValue,
  telemetryHealthQueries,
  telemetryHealthSamples,
  TelemetryQueryEngine,
  TelemetryQueryError,
} from '@mosetta/telemetry/query';
import type { ITelemetryMqlBatchItem, ITelemetryMqlBatchResult, TTelemetryDataset } from '@mosetta/telemetry/query';
import { McpToolError } from '../errors';
import type { IMcpTool } from '../protocol/mcp';
import type { ISiteCallOptions } from './mcpSiteModels';
import { MCP_TOOL_SCHEMAS, McpToolArgs } from './mcpToolSchemas';
import type { TToolArgs } from './mcpToolSchemas';

const { SITE } = MCP_TOOL_SCHEMAS;
const READ_ONLY = { readOnlyHint: true } as const;
const HEALTH_WINDOWS = ['1h', '24h', '7d'] as const;
type TSiteHealthWindow = (typeof HEALTH_WINDOWS)[number];

const QUERY_FIELDS = {
  q: { type: 'string', maxLength: QUERY_MAX_LENGTH, description: 'MQL query. Use telemetry_schema for fields, examples, and retention.' },
  from: { type: 'string', format: 'date-time', description: 'Beginning of the time window, in ISO 8601.' },
  to: { type: 'string', format: 'date-time', description: 'End of the time window, in ISO 8601.' },
} as const;

function resultDataset(batch: ITelemetryMqlBatchResult, id: string): TTelemetryDataset {
  const result = batch.results.find((item) => item.id === id);
  if (!result) throw new McpToolError(`the query returned no result for ${id}`);
  if ('error' in result) throw new McpToolError(result.error.message, result.error);
  return result.dataset;
}

function windowOf(window: unknown): TSiteHealthWindow {
  if (window === undefined) return '24h';
  if (window === '1h' || window === '24h' || window === '7d') return window;
  throw new McpToolError('window: 1h, 24h, or 7d');
}

/** MCP tools for an authenticated project's telemetry and saved dashboards. */
export class McpTelemetryToolset {
  constructor(private readonly callSite: (options: ISiteCallOptions) => Promise<unknown>) {}

  tools(): IMcpTool[] {
    return [this.schemaTool(), this.queryTool(), this.healthTool(), this.traceTool(), this.dashboardListTool(), this.dashboardSaveTool()];
  }

  private schemaTool(): IMcpTool {
    return {
      name: 'telemetry_schema',
      title: 'Get telemetry schema',
      description: 'Read this project’s system fields, events from connected tile palettes, data retention and MQL syntax examples.',
      inputSchema: McpToolArgs.schema({ site: SITE }, ['site']),
      annotations: READ_ONLY,
      call: (args) => this.callSite({ site: McpToolArgs.site(args), path: `${TELEMETRY_PATH}/schema` }),
    };
  }

  private queryTool(): IMcpTool {
    return {
      name: 'telemetry_query',
      title: 'Run telemetry queries',
      description: 'Run one MQL query or a batch of up to 12. Returns typed event, table, time series, KPI, or funnel datasets and retention warnings. Use limits to keep the result small.',
      inputSchema: {
        ...McpToolArgs.schema({
          site: SITE,
          ...QUERY_FIELDS,
          queries: {
            type: 'array', minItems: 1, maxItems: QUERY_MAX_BATCH_SIZE,
            items: McpToolArgs.schema({ id: { type: 'string', minLength: 1 }, ...QUERY_FIELDS }, ['id', 'q']),
          },
        }, ['site']),
        oneOf: [{ required: ['q'] }, { required: ['queries'] }],
      },
      annotations: READ_ONLY,
      call: (args) => this.query(args),
    };
  }

  private query({ site: named, queries, q, from, to }: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site({ site: named });
    if (queries !== undefined && (q !== undefined || from !== undefined || to !== undefined)) {
      throw new McpToolError('provide either q with optional from/to, or queries with bounds on each item');
    }
    try {
      const prepared = TelemetryQueryEngine.parseBatch(queries === undefined ? { q, from, to } : { queries });
      const { id: _id, ...query } = prepared.queries[0];
      const body = prepared.single ? query : { queries: prepared.queries };
      return this.callSite({ site, path: `${TELEMETRY_PATH}/query`, body });
    } catch (caught) {
      if (caught instanceof TelemetryQueryError) throw new McpToolError(caught.message);
      throw caught;
    }
  }

  private healthTool(): IMcpTool {
    return {
      name: 'site_health',
      title: 'Check site health',
      description: 'Summarize site health with comparisons to the previous period, affected pages and tiles, top errors with sample stacks, and active alert rules.',
      inputSchema: McpToolArgs.schema({ site: SITE, window: { type: 'string', enum: HEALTH_WINDOWS, default: '24h' } }, ['site']),
      annotations: READ_ONLY,
      call: (args) => this.health(McpToolArgs.site(args), windowOf(args.window)),
    };
  }

  private async batch(site: string, queries: readonly ITelemetryMqlBatchItem[]): Promise<ITelemetryMqlBatchResult> {
    const body = await this.callSite({ site, path: `${TELEMETRY_PATH}/query`, body: { queries } });
    return body as ITelemetryMqlBatchResult;
  }

  private async health(site: string, window: TSiteHealthWindow): Promise<unknown> {
    const routeQueries = telemetryHealthQueries({ window, group: 'route' });
    const tileGroups = telemetryHealthQueries({ window, group: 'tile' }).find(({ id }) => id === 'groups')!;
    const [health, active] = await Promise.all([
      this.batch(site, [...routeQueries, { ...tileGroups, id: 'tiles' }]),
      this.callSite({ site, path: `${TELEMETRY_PATH}/alerts/active` }) as Promise<{ alerts: readonly IActiveTelemetryAlert[] }>,
    ]);
    const topErrors = resultDataset(health, 'errors');
    const sampleQueries = topErrors.kind === 'table' ? telemetryHealthSamples(topErrors.rows, topErrors.meta) : [];
    const samples = sampleQueries.length ? (await this.batch(site, sampleQueries)).results : [];
    const errorSamples = Object.fromEntries(samples.map((sample) => [sample.id, 'error' in sample
      ? { error: sample.error }
      : sample.dataset.kind === 'events' ? sample.dataset.rows[0] ?? null : null]));
    return {
      window,
      summary: resultDataset(health, 'summary'),
      pages: resultDataset(health, 'groups'),
      tiles: resultDataset(health, 'tiles'),
      topErrors,
      errorSamples,
      alerts: active.alerts,
    };
  }

  private traceTool(): IMcpTool {
    return {
      name: 'lookup_trace',
      title: 'Look up a trace',
      description: 'Read the events of a trace ID from the last 14 days in chronological order, including available symbolicated stack frames. The result is bounded to 200 events.',
      inputSchema: McpToolArgs.schema({ site: SITE, traceId: { type: 'string', minLength: 1, maxLength: 64 } }, ['site', 'traceId']),
      annotations: READ_ONLY,
      call: (args) => this.trace(args),
    };
  }

  private async trace(args: TToolArgs): Promise<unknown> {
    const site = McpToolArgs.site(args);
    const traceId = McpToolArgs.stringArg(args, 'traceId', { pattern: /^\S{1,64}$/, expected: 'a trace ID from a telemetry event' });
    const answer = await this.callSite({
      site,
      path: `${TELEMETRY_PATH}/query`,
      body: { q: `last=14d traceId=${quoteTelemetryValue(traceId)} | limit 200` },
    });
    const dataset = answer as TTelemetryDataset;
    if (dataset.kind !== 'events') throw new McpToolError('the trace query did not return events');
    return { ...dataset, traceId, rows: [...dataset.rows].sort((a, b) => a.ts.localeCompare(b.ts)) };
  }

  private dashboardListTool(): IMcpTool {
    return {
      name: 'list_dashboards',
      title: 'List telemetry dashboards',
      description: 'List saved dashboards and their MQL widget definitions for this project.',
      inputSchema: McpToolArgs.schema({ site: SITE }, ['site']),
      annotations: READ_ONLY,
      call: (args) => this.callSite({ site: McpToolArgs.site(args), path: `${TELEMETRY_PATH}/dashboards` }),
    };
  }

  private dashboardSaveTool(): IMcpTool {
    const widget = McpToolArgs.schema({
      id: { type: 'string', pattern: '^[A-Za-z0-9_-]+$', maxLength: 64 },
      title: { type: 'string', minLength: 1, maxLength: 120 },
      viz: { type: 'string', enum: ['kpi', 'timeseries', 'table', 'funnel'] },
      query: QUERY_FIELDS.q,
      span: { type: 'integer', enum: [1, 2] },
    }, ['id', 'title', 'viz', 'query']);
    return {
      name: 'save_dashboard',
      title: 'Save a telemetry dashboard',
      description: 'Create a dashboard or replace the existing one with the same slug in this project. Every widget query must be valid MQL. Use telemetry_query to preview queries before saving.',
      inputSchema: McpToolArgs.schema({
        site: SITE,
        slug: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$', maxLength: 80 },
        title: { type: 'string', minLength: 1, maxLength: 120 },
        description: { type: 'string', maxLength: 500 },
        widgets: { type: 'array', items: widget, maxItems: QUERY_MAX_BATCH_SIZE },
      }, ['site', 'slug', 'title', 'widgets']),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      call: ({ site, slug, title, description, widgets }) => this.callSite({
        site: McpToolArgs.site({ site }),
        path: `${TELEMETRY_PATH}/dashboards`,
        body: { slug, title, description, widgets },
      }),
    };
  }
}
