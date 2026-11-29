import { describe, expect, it } from 'vitest';
import { ClickHouseSqlBuilder } from '../src/clickhouseSql';
import { TelemetryQueryError } from '../src/errors';

describe('ClickHouseSqlBuilder cluster migrations', () => {
  it('defaults to single-node MergeTree and AggregatingMergeTree', () => {
    const ddl = ClickHouseSqlBuilder.migrations();
    expect(ddl[0]).toContain('ENGINE = MergeTree');
    expect(ddl[0]).not.toContain('ON CLUSTER');
    expect(ddl[1]).toContain('ENGINE = AggregatingMergeTree');
  });

  it('supports ON CLUSTER and ReplicatedMergeTree for multi-node ClickHouse Keeper setups', () => {
    const ddl = ClickHouseSqlBuilder.migrations({ cluster: 'mosetta_ch', replicated: true });
    expect(ddl[0]).toContain('CREATE TABLE IF NOT EXISTS telemetry_events ON CLUSTER mosetta_ch');
    expect(ddl[0]).toContain('ENGINE = ReplicatedMergeTree');
    expect(ddl[1]).toContain('CREATE TABLE IF NOT EXISTS telemetry_stage_rollups ON CLUSTER mosetta_ch');
    expect(ddl[1]).toContain('ENGINE = ReplicatedAggregatingMergeTree');
    expect(ddl[2]).toContain('CREATE MATERIALIZED VIEW IF NOT EXISTS telemetry_stage_rollups_mv ON CLUSTER mosetta_ch');
  });

  it('rejects invalid ClickHouse cluster names', () => {
    expect(() => ClickHouseSqlBuilder.migrations({ cluster: 'bad; DROP TABLE x' })).toThrow(TelemetryQueryError);
  });
});
