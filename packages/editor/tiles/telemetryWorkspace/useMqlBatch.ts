import type { ITelemetryMqlBatchItem } from '@mosetta/telemetry/query';
import { useEffect, useState } from 'react';
import { Errors } from '@mosetta/core';
import { TelemetryClient, type TMqlResult } from '../../src/telemetry/telemetryClient';

type TMqlSnapshot
  = | { readonly key: string; readonly results: readonly TMqlResult[]; readonly error?: never }
  | { readonly key: string; readonly results?: never; readonly error: string };

export interface IMqlBatchState {
  readonly loading: boolean;
  readonly error?: string;
  readonly results: readonly TMqlResult[];
}

export function useMqlBatch(endpoint: string, queries: readonly ITelemetryMqlBatchItem[], revision = 0): IMqlBatchState {
  const [snapshot, setSnapshot] = useState<TMqlSnapshot | null>(null);
  const payload = JSON.stringify(queries);
  const key = `${endpoint}:${revision}:${payload}`;
  useEffect(() => {
    if (payload === '[]') return undefined;
    const controller = new AbortController();
    const client = new TelemetryClient(endpoint);
    const batch = JSON.parse(payload) as readonly ITelemetryMqlBatchItem[];
    void client.fetchBatch(batch, controller.signal).then(
      (results) => {
        if (!controller.signal.aborted) setSnapshot({ key, results });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setSnapshot({ key, error: Errors.toError(error).message });
      },
    );
    return () => controller.abort();
  }, [endpoint, key, payload]);
  const current = snapshot?.key === key ? snapshot : null;
  return {
    loading: queries.length > 0 && current === null,
    error: current?.error,
    results: current?.results ?? [],
  };
}
