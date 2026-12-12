import { Errors } from '@mosetta/core';
import { TelemetryQueryError } from './errors';
import type { IAggregateMetricSpec, TFilterNode, TQueryFieldRef } from './queryTypes';

const RAW_ERROR = 'kind = \'error\' OR level = \'error\' OR status_code >= 500';

interface IMetricExpressions {
  numeric(field: TQueryFieldRef): string;
  group(field: TQueryFieldRef): string;
  filter(node: TFilterNode): string;
}

export class TelemetryQueryMetricCompiler {
  static raw(metric: IAggregateMetricSpec, expressions: IMetricExpressions): string {
    switch (metric.fn) {
      case 'count':
        return 'count()';
      case 'traces':
        return 'uniqExactIf(trace_id, trace_id != \'\')';
      case 'visitors':
        return 'uniqExactIf(visitor_hash, visitor_hash != \'\')';
      case 'errors':
        return `countIf(${RAW_ERROR})`;
      case 'error_rate':
        return `if(count() = 0, 0, 100.0 * countIf(${RAW_ERROR}) / count())`;
      case 'count_if':
        return `countIf(${expressions.filter(metric.filter!)})`;
      case 'uniq': {
        const field = expressions.group(metric.field!);
        return `uniqExactIf(${field}, toString(${field}) != '')`;
      }
      case 'p50':
      case 'p95':
        return `round(quantileTDigest(${Number(metric.fn.slice(1)) / 100})(${expressions.numeric(metric.field!)}), 2)`;
      case 'p99':
        return `round(quantileExact(0.99)(${expressions.numeric(metric.field!)}), 2)`;
      case 'avg':
      case 'sum':
        return `round(${metric.fn}(${expressions.numeric(metric.field!)}), 2)`;
      case 'min':
      case 'max':
        return `${metric.fn}(${expressions.numeric(metric.field!)})`;
      default:
        return Errors.assertNever(metric.fn, 'MQL metric SQL');
    }
  }

  static rollup(metric: IAggregateMetricSpec): string {
    switch (metric.fn) {
      case 'count':
        return 'countMerge(events)';
      case 'traces':
        return 'uniqMerge(traces)';
      case 'visitors':
        return 'uniqMerge(visitors)';
      case 'errors':
        return 'sumMerge(errors)';
      case 'error_rate':
        return 'if(countMerge(events) = 0, 0, 100.0 * sumMerge(errors) / countMerge(events))';
      case 'p50':
        return 'round(quantilesTDigestMerge(0.5, 0.95)(durations)[1], 2)';
      case 'p95':
        return 'round(quantilesTDigestMerge(0.5, 0.95)(durations)[2], 2)';
      case 'count_if':
      case 'uniq':
      case 'p99':
      case 'avg':
      case 'min':
      case 'max':
      case 'sum':
        throw new TelemetryQueryError(`"${metric.fn}" requires Full detail`);
      default:
        return Errors.assertNever(metric.fn, 'MQL rollup metric SQL');
    }
  }
}
