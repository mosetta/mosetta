import { TelemetryQueryError } from './errors';
import { TELEMETRY_QUERY_RETENTION } from './queryRetention';

export interface IClickHouseMigrationsOptions {
  readonly retentionDays?: number;
  readonly rollupRetentionDays?: number;
  /** Optional ClickHouse cluster name for `ON CLUSTER <name>` DDL in multi-node setups. */
  readonly cluster?: string;
  /** When `true`, creates `ReplicatedMergeTree` / `ReplicatedAggregatingMergeTree` tables (requires ClickHouse Keeper). */
  readonly replicated?: boolean;
}

function buildEventsDdl(onCluster: string, engine: string, rawDays: number): string {
  return `CREATE TABLE IF NOT EXISTS telemetry_events${onCluster} (
      ts                DateTime64(3, 'UTC'),
      project_id        LowCardinality(String),
      trace_id          String,
      span_id           String,
      parent_span_id    String,
      visitor_hash      String,
      kind              LowCardinality(String),
      level             LowCardinality(String),
      name              LowCardinality(String),
      stage             LowCardinality(String),
      host              LowCardinality(String),
      route             LowCardinality(String),
      page_id           LowCardinality(String),
      path              String,
      tile_brand        LowCardinality(String),
      tile_name         LowCardinality(String),
      tile_version      LowCardinality(String),
      tile_side         LowCardinality(String),
      node_id           String,
      status_code       UInt16,
      duration_ms       Float32,
      error_fingerprint String,
      message           String,
      attrs_str         Map(LowCardinality(String), String),
      attrs_num         Map(LowCardinality(String), Float64),
      stack_hash        UInt64 MATERIALIZED cityHash64(tile_brand, tile_name, tile_version, tile_side, attrs_str['stack']),
      INDEX idx_trace     trace_id          TYPE bloom_filter(0.01) GRANULARITY 4,
      INDEX idx_visitor   visitor_hash      TYPE bloom_filter(0.01) GRANULARITY 4,
      INDEX idx_err       error_fingerprint TYPE bloom_filter(0.01) GRANULARITY 4,
      INDEX idx_msg       message           TYPE tokenbf_v1(10240, 3, 0) GRANULARITY 4,
      INDEX idx_attr_keys mapKeys(attrs_str)   TYPE bloom_filter(0.01) GRANULARITY 4,
      INDEX idx_attr_vals mapValues(attrs_str) TYPE bloom_filter(0.01) GRANULARITY 4
    )
    ENGINE = ${engine}
    PARTITION BY toYYYYMMDD(ts)
    ORDER BY (project_id, name, route, ts, trace_id)
    TTL toDateTime(ts) + INTERVAL ${rawDays} DAY DELETE`;
}

function buildSymbolicatedStacksDdl(onCluster: string, engine: string, rawDays: number): string {
  return `CREATE TABLE IF NOT EXISTS telemetry_symbolicated_stacks${onCluster} (
      project_id      LowCardinality(String),
      stack_hash      UInt64,
      tile_brand      LowCardinality(String),
      tile_name       LowCardinality(String),
      tile_version    LowCardinality(String),
      tile_side       LowCardinality(String),
      resolved_stack  String,
      top_file        String,
      top_line        UInt32,
      top_col         UInt32,
      top_function    String,
      status          LowCardinality(String),
      symbolicated_at DateTime64(3, 'UTC')
    )
    ENGINE = ${engine}
    ORDER BY (project_id, stack_hash)
    TTL toDateTime(symbolicated_at) + INTERVAL ${rawDays} DAY DELETE`;
}

/** Builds idempotent ClickHouse DDL statements for events, rollups, and deduplicated symbolicated stacks. */
export function buildClickHouseMigrations(options: IClickHouseMigrationsOptions = {}): readonly string[] {
  const rawDays = Math.max(1, Math.trunc(options.retentionDays ?? TELEMETRY_QUERY_RETENTION.rawDays));
  const rollupDays = Math.max(7, Math.trunc(options.rollupRetentionDays ?? TELEMETRY_QUERY_RETENTION.rollupDays));
  const clusterName = options.cluster?.trim() || '';
  if (clusterName && !/^[a-zA-Z0-9_]+$/.test(clusterName)) {
    throw new TelemetryQueryError(`Invalid ClickHouse cluster name: ${JSON.stringify(clusterName)}`, 0);
  }
  const onCluster = clusterName ? ` ON CLUSTER ${clusterName}` : '';
  const eventsEngine = options.replicated
    ? 'ReplicatedMergeTree(\'/clickhouse/tables/{shard}/telemetry_events\', \'{replica}\')'
    : 'MergeTree';
  const rollupsEngine = options.replicated
    ? 'ReplicatedAggregatingMergeTree(\'/clickhouse/tables/{shard}/telemetry_stage_rollups\', \'{replica}\')'
    : 'AggregatingMergeTree';
  const symbolicatedEngine = options.replicated
    ? 'ReplicatedReplacingMergeTree(\'/clickhouse/tables/{shard}/telemetry_symbolicated_stacks\', \'{replica}\', symbolicated_at)'
    : 'ReplacingMergeTree(symbolicated_at)';

  return [
    buildEventsDdl(onCluster, eventsEngine, rawDays),
    `CREATE TABLE IF NOT EXISTS telemetry_stage_rollups${onCluster} (
      bucket       DateTime('UTC'),
      project_id   LowCardinality(String),
      route        LowCardinality(String),
      name         LowCardinality(String),
      stage        LowCardinality(String),
      traces       AggregateFunction(uniq, String),
      visitors     AggregateFunction(uniq, String),
      events       AggregateFunction(count),
      errors       AggregateFunction(sum, UInt64),
      durations    AggregateFunction(quantilesTDigest(0.5, 0.95), Float32)
    )
    ENGINE = ${rollupsEngine}
    PARTITION BY toYYYYMM(bucket)
    ORDER BY (project_id, route, bucket, name, stage)
    TTL bucket + INTERVAL ${rollupDays} DAY DELETE`,
    `CREATE MATERIALIZED VIEW IF NOT EXISTS telemetry_stage_rollups_mv${onCluster}
    TO telemetry_stage_rollups AS
    SELECT
      toStartOfMinute(ts) AS bucket,
      project_id,
      route,
      name,
      stage,
      uniqState(trace_id) AS traces,
      uniqState(visitor_hash) AS visitors,
      countState() AS events,
      sumState(toUInt64(kind = 'error' OR level = 'error' OR status_code >= 500)) AS errors,
      quantilesTDigestState(0.5, 0.95)(duration_ms) AS durations
    FROM telemetry_events
    GROUP BY bucket, project_id, route, name, stage`,
    `ALTER TABLE telemetry_events${onCluster}
      ADD COLUMN IF NOT EXISTS stack_hash UInt64 MATERIALIZED cityHash64(tile_brand, tile_name, tile_version, tile_side, attrs_str['stack'])`,
    `ALTER TABLE telemetry_events${onCluster}
      ADD INDEX IF NOT EXISTS idx_visitor visitor_hash TYPE bloom_filter(0.01) GRANULARITY 4`,
    `ALTER TABLE telemetry_stage_rollups${onCluster}
      MODIFY TTL bucket + INTERVAL ${rollupDays} DAY DELETE
      SETTINGS materialize_ttl_after_modify = 0`,
    buildSymbolicatedStacksDdl(onCluster, symbolicatedEngine, rawDays),
  ];
}
