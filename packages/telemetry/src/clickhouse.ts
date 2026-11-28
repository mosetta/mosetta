export { ClickHouseRowMapper } from './clickhouseMapper';
export type {
  IClickHousePipelineEdgeRow,
  IClickHousePipelineRows,
  IClickHousePipelineStageRow,
  IClickHousePipelineSummaryRow,
  IClickHouseRow,
} from './clickhouseMapper';
export { ClickHouseSqlBuilder } from './clickhouseSql';
export type {
  IClickHouseMigrationsOptions,
  IClickHousePipelineQueries,
  IClickHouseWhereInput,
} from './clickhouseSql';
export { ClickHouseTelemetryStore } from './clickhouseStore';
export type { IClickHouseConfig } from './clickhouseStore';

import { ClickHouseSqlBuilder } from './clickhouseSql';
import type { IClickHouseMigrationsOptions } from './clickhouseSql';

/**
 * DDL statements creating the unified telemetry table and rollup materialized view.
 * @deprecated Use ClickHouseSqlBuilder.migrations(...) instead.
 */
export function clickhouseMigrations(options: IClickHouseMigrationsOptions = {}): readonly string[] {
  return ClickHouseSqlBuilder.migrations(options);
}
