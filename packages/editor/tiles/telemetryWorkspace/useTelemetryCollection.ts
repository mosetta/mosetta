import { Errors } from '@mosetta/core';
import { useEffect, useState } from 'react';
import { TelemetryClient } from '../../src/telemetry/telemetryClient';

type TLoadCollection<T> = (client: TelemetryClient, signal: AbortSignal) => Promise<readonly T[]>;

interface ICollectionSnapshot<T> {
  readonly endpoint: string;
  readonly revision: number;
  readonly items: readonly T[];
  readonly error: string | null;
}

export interface ITelemetryCollection<T> {
  readonly items: readonly T[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
}

export function useTelemetryCollection<T>(endpoint: string, load: TLoadCollection<T>): ITelemetryCollection<T> {
  const [snapshot, setSnapshot] = useState<ICollectionSnapshot<T> | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void load(new TelemetryClient(endpoint), controller.signal).then(
      (items) => {
        if (!controller.signal.aborted) setSnapshot({ endpoint, revision, items, error: null });
      },
      (reason: unknown) => {
        if (!controller.signal.aborted) setSnapshot({ endpoint, revision, items: [], error: Errors.toError(reason).message });
      },
    );
    return () => controller.abort();
  }, [endpoint, load, revision]);
  const current = snapshot?.endpoint === endpoint ? snapshot : null;
  return {
    items: current?.items ?? [],
    loading: current?.revision !== revision,
    error: current?.error ?? null,
    refresh: (): void => setRevision((value) => value + 1),
  };
}
