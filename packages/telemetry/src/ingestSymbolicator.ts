import type {
  ISymbolicateRequestItem,
  ISymbolicateResponseItem,
  ISymbolicatedStackRecord,
  ITelemetryEvent,
  ITelemetryStore,
} from './types';

export const SYMBOLICATE_SECRET_HEADER = 'x-mosetta-symbolicate-secret';

export function filterSymbolicatedRecords(raw: unknown): ISymbolicatedStackRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((r): r is ISymbolicatedStackRecord => Boolean(
    r && typeof r === 'object'
    && typeof (r as ISymbolicatedStackRecord).projectId === 'string'
    && typeof (r as ISymbolicatedStackRecord).stackHash === 'string',
  )).slice(0, 100);
}

export interface ISymbolicationWorkerOptions {
  readonly store: ITelemetryStore;
  readonly endpointUrl: string;
  readonly secret: string;
  /** Interval in ms between periodic background symbolication sweeps (default 60_000). */
  readonly intervalMs?: number;
  /** Number of new unique error stacks that immediately trigger a background sweep (default 20). */
  readonly batchThreshold?: number;
  /** Maximum stacks per conversion request (default 50). */
  readonly maxBatchSize?: number;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Non-blocking background symbolication worker for Node telemetry-ingest.
 * Sends batches of unique un-symbolicated stacks to the internal API conversion endpoint
 * (without holding any S3/R2 credentials) and inserts resolved metadata into ClickHouse.
 */
export class TelemetrySymbolicationWorker {
  private readonly store: ITelemetryStore;

  private readonly endpointUrl: string;

  private readonly secret: string;

  private readonly batchThreshold: number;

  private readonly maxBatchSize: number;

  private readonly fetchImpl: typeof fetch;

  private readonly pendingKeys = new Set<string>();

  private timer: ReturnType<typeof setInterval> | null = null;

  private running = false;

  constructor(options: ISymbolicationWorkerOptions) {
    this.store = options.store;
    this.endpointUrl = options.endpointUrl.trim();
    this.secret = options.secret.trim();
    this.batchThreshold = Math.max(1, options.batchThreshold ?? 20);
    this.maxBatchSize = Math.max(1, Math.min(100, options.maxBatchSize ?? 50));
    this.fetchImpl = (options.fetchImpl ?? fetch).bind(globalThis);

    const intervalMs = options.intervalMs ?? 60_000;
    if (intervalMs > 0) {
      this.timer = setInterval(() => {
        void this.runOnce();
      }, intervalMs);
      (this.timer as unknown as { unref?: () => void }).unref?.();
    }
  }

  /** Tracks newly ingested error stacks and triggers a non-blocking sweep once threshold is met. */
  observeEvents(events: readonly ITelemetryEvent[]): void {
    for (const ev of events) {
      const stack = typeof ev.attrs.stack === 'string' ? ev.attrs.stack.trim() : '';
      if (!stack || !ev.projectId) continue;
      const key = `${ev.projectId}|${ev.tileBrand}|${ev.tileName}|${ev.tileVersion}|${ev.tileSide}|${stack.slice(0, 120)}`;
      this.pendingKeys.add(key);
    }
    if (this.pendingKeys.size >= this.batchThreshold) {
      void this.runOnce();
    }
  }

  /** Sweeps un-symbolicated stacks from the store, calls the conversion endpoint, and persists results. */
  async runOnce(): Promise<number> {
    if (this.running || !this.store.listUnsymbolicatedStacks || !this.store.writeSymbolicatedStacks) {
      return 0;
    }
    this.running = true;
    this.pendingKeys.clear();
    try {
      const items = await this.store.listUnsymbolicatedStacks(this.maxBatchSize);
      if (items.length === 0) return 0;
      const payload: { readonly items: readonly ISymbolicateRequestItem[] } = {
        items: items.map((item) => ({
          projectId: item.projectId,
          stackHash: item.stackHash,
          tileBrand: item.tileBrand,
          tileName: item.tileName,
          tileVersion: item.tileVersion,
          tileSide: item.tileSide,
          rawStack: item.rawStack,
        })),
      };
      const response = await this.fetchImpl(this.endpointUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          [SYMBOLICATE_SECRET_HEADER]: this.secret,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) return 0;
      const body = (await response.json()) as { readonly results?: readonly ISymbolicateResponseItem[] };
      const results: readonly ISymbolicateResponseItem[] = Array.isArray(body.results)
        ? (body.results as readonly ISymbolicateResponseItem[])
        : [];
      if (results.length === 0) return 0;

      const byKey = new Map(items.map((item) => [`${item.projectId}:${item.stackHash}`, item]));
      const now = new Date().toISOString();
      const records: ISymbolicatedStackRecord[] = [];
      for (const res of results) {
        const meta = byKey.get(`${res.projectId}:${res.stackHash}`);
        if (!meta) continue;
        records.push({
          projectId: res.projectId,
          stackHash: res.stackHash,
          tileBrand: meta.tileBrand,
          tileName: meta.tileName,
          tileVersion: meta.tileVersion,
          tileSide: meta.tileSide,
          resolvedStack: res.resolvedStack,
          topFile: res.topFile,
          topLine: res.topLine,
          topCol: res.topCol,
          topFunction: res.topFunction,
          status: res.status,
          symbolicatedAt: now,
        });
      }
      if (records.length > 0) {
        await this.store.writeSymbolicatedStacks(records);
      }
      return records.length;
    } catch {
      // safe: background symbolication is best-effort and never blocks ingest or crashes the collector
      return 0;
    } finally {
      this.running = false;
    }
  }

  close(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
