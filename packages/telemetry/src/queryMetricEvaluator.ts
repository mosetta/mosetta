import { Errors } from '@mosetta/core';
import type { IAggregateMetricSpec, TFilterNode, TQueryFieldRef } from './queryTypes';
import type { ITelemetryEvent } from './types';

type TQueryPredicate = (node: TFilterNode | null, event: ITelemetryEvent) => boolean;

interface IMetricValues {
  readonly numeric: number[];
  readonly distinct: Set<string>;
  matches: number;
}

const EMPTY_METRIC_VALUES: IMetricValues = { numeric: [], distinct: new Set(), matches: 0 };

function distinctValue(values: Set<string>, value: string | null): void {
  if (value) values.add(value);
}

export class TelemetryQueryMetricEvaluator {
  private readonly values = new Map<string, IMetricValues>();

  private readonly traceIds = new Set<string>();

  private readonly visitors = new Set<string>();

  private count = 0;

  private errors = 0;

  static fieldString(ev: ITelemetryEvent, field: TQueryFieldRef): string | null {
    const value = field.kind === 'system' ? ev[field.field] : ev.attrs[field.key];
    return value === undefined || value === null ? null : String(value);
  }

  static fieldNumber(ev: ITelemetryEvent, field: TQueryFieldRef): number | null {
    const value = field.kind === 'system' ? ev[field.field] : ev.attrs[field.key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (field.kind === 'attr' && typeof value === 'string' && value.trim() !== '') {
      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    }
    return null;
  }

  static quantile(sorted: readonly number[], q: number): number {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
    return Math.round(sorted[idx] * 100) / 100;
  }

  record(event: ITelemetryEvent, metrics: readonly IAggregateMetricSpec[], evaluate: TQueryPredicate): void {
    this.count++;
    if (event.kind === 'error' || event.level === 'error' || event.statusCode >= 500) this.errors++;
    distinctValue(this.traceIds, event.traceId);
    distinctValue(this.visitors, event.visitorHash);
    for (const metric of metrics) this.recordMetric(event, metric, evaluate);
  }

  private recordMetric(event: ITelemetryEvent, metric: IAggregateMetricSpec, evaluate: TQueryPredicate): void {
    if (!metric.field && !metric.filter) return;
    let metricValues = this.values.get(metric.alias);
    if (!metricValues) {
      metricValues = { numeric: [], distinct: new Set<string>(), matches: 0 };
      this.values.set(metric.alias, metricValues);
    }
    if (metric.filter) {
      if (evaluate(metric.filter, event)) metricValues.matches++;
      return;
    }
    if (!metric.field) return;
    if (metric.fn === 'uniq') {
      distinctValue(metricValues.distinct, TelemetryQueryMetricEvaluator.fieldString(event, metric.field));
      return;
    }
    const value = TelemetryQueryMetricEvaluator.fieldNumber(event, metric.field);
    if (value !== null) metricValues.numeric.push(value);
  }

  metric(metric: IAggregateMetricSpec): number {
    const values = this.readMetricValues(metric.alias);
    switch (metric.fn) {
      case 'count':
        return this.count;
      case 'traces':
        return this.traceIds.size;
      case 'visitors':
        return this.visitors.size;
      case 'errors':
        return this.errors;
      case 'error_rate':
        return this.errorRate();
      case 'count_if':
        return values.matches;
      case 'uniq':
        return values.distinct.size;
      case 'p50':
      case 'p95':
      case 'p99':
      case 'avg':
      case 'min':
      case 'max':
      case 'sum':
        return this.numericMetric(metric.fn, values.numeric);
      default:
        return Errors.assertNever(metric.fn, 'MQL metric');
    }
  }

  private readMetricValues(alias: string): IMetricValues {
    return this.values.get(alias) ?? EMPTY_METRIC_VALUES;
  }

  private errorRate(): number {
    return this.count === 0 ? 0 : (100 * this.errors) / this.count;
  }

  private numericMetric(fn: 'p50' | 'p95' | 'p99' | 'avg' | 'min' | 'max' | 'sum', values: number[]): number {
    if (values.length === 0) return 0;
    const nums = values.sort((a, b) => a - b);
    switch (fn) {
      case 'p50':
        return TelemetryQueryMetricEvaluator.quantile(nums, 0.5);
      case 'p95':
        return TelemetryQueryMetricEvaluator.quantile(nums, 0.95);
      case 'p99':
        return Math.round(nums[Math.min(nums.length - 1, Math.floor(nums.length * 0.99))] * 100) / 100;
      case 'min':
        return nums[0];
      case 'max':
        return nums[nums.length - 1];
      case 'sum':
        return Math.round(nums.reduce((a, b) => a + b, 0) * 100) / 100;
      case 'avg':
        return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 100) / 100;
      default:
        return Errors.assertNever(fn, 'MQL numeric metric');
    }
  }
}
