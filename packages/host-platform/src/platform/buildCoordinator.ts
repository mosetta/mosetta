import type { ICallerFetch } from '@mosetta/server-action/core';
import { CODE_IO_ORIGIN } from '@mosetta/server-action/server';
import { HostPlatformConfigError } from '../errors';

/** Header naming the expected builder image version on ping and build requests. */
export const BUILDER_VERSION_HEADER = 'x-mosetta-builder';

/** Build request payload dispatched to a build coordinator (container, worker, or remote service). */
export interface IBuilderJob {
  readonly path: '/build' | '/build-sources';
  readonly version: string;
  readonly body: ArrayBuffer;
}

/** Portable build coordinator port behind Layer 1 implementations (e.g. Cloudflare Builder DO or HTTP builder). */
export interface IBuildCoordinator {
  run(job: IBuilderJob, admission: ICallerFetch): Promise<Response>;
}

export interface IHttpBuildCoordinatorOptions {
  /** Base URL of the builder HTTP server (e.g. `http://builder:8080` or `https://builder.internal`). */
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
  /** Maximum time in milliseconds to wait for `GET /ping` to return `204` (default: 10000). */
  readonly pingTimeoutMs?: number;
  /** Delay in milliseconds between ping retries (default: 300). */
  readonly pingIntervalMs?: number;
}

const DEFAULT_PING_TIMEOUT_MS = 10_000;
const DEFAULT_PING_INTERVAL_MS = 300;

function normalizeBuilderBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  const parsed = new URL(trimmed);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new HostPlatformConfigError(`Invalid builder base URL: ${raw}`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

const isValidBuildJob = (job: IBuilderJob, admission: ICallerFetch): boolean => Boolean(
  job
  && ['/build', '/build-sources'].includes(job.path)
  && job.body instanceof ArrayBuffer
  && typeof job.version === 'string'
  && admission
  && typeof admission.fetch === 'function',
);

const isLeaseFresh = (lease: unknown, now: number): boolean => {
  const current = lease as { deadlineMs?: number; checkedAtMs?: number } | null;
  return Boolean(
    current
    && Number.isSafeInteger(now)
    && Number.isSafeInteger(current.deadlineMs)
    && Number.isSafeInteger(current.checkedAtMs)
    && now >= current.checkedAtMs!
    && now < current.deadlineMs!,
  );
};

/** Validates a build job + private admission lease and dispatches the payload over HTTP. */
export class HttpBuildCoordinator implements IBuildCoordinator {
  private readonly baseUrl: string;

  private readonly send: typeof fetch;

  private readonly pingTimeoutMs: number;

  private readonly pingIntervalMs: number;

  constructor(options: IHttpBuildCoordinatorOptions) {
    this.baseUrl = normalizeBuilderBaseUrl(options.baseUrl);
    this.send = options.fetchImpl ?? fetch.bind(globalThis);
    this.pingTimeoutMs = options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
  }

  private async waitForVersion(): Promise<string | null> {
    const deadline = Date.now() + Math.max(0, this.pingTimeoutMs);
    for (;;) {
      try {
        const res = await this.send(`${this.baseUrl}/ping`);
        await res.body?.cancel();
        if (res.status === 204) return res.headers.get(BUILDER_VERSION_HEADER) ?? '';
      } catch {
        // fallback: builder may still be starting or temporarily unreachable while polling /ping
      }
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, this.pingIntervalMs));
    }
  }

  async run(job: IBuilderJob, admission: ICallerFetch): Promise<Response> {
    if (!isValidBuildJob(job, admission)) return new Response(null, { status: 403 });
    const running = await this.waitForVersion();
    if (running === null) {
      return new Response('mosetta builder: the builder did not answer', { status: 503, headers: { 'retry-after': '30' } });
    }
    if (job.version && running !== job.version) {
      return new Response(
        `mosetta builder: being updated to ${job.version} (this builder ran ${running || 'an older one'}) — try again shortly`,
        { status: 503, headers: { 'retry-after': '30' } },
      );
    }
    const address = new URL('/build', CODE_IO_ORIGIN);
    address.searchParams.set('side', 'private');
    address.searchParams.set('key', '');
    const leaseRes = await admission.fetch(new Request(address, { method: 'POST' }));
    if (!leaseRes.ok) return leaseRes;
    if (!isLeaseFresh(await leaseRes.json(), Date.now())) {
      return new Response('mosetta builder: authorization expired', { status: 403 });
    }
    const outward = new Request(`${this.baseUrl}${job.path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-tar',
        [BUILDER_VERSION_HEADER]: job.version,
      },
      body: job.body,
    });
    return this.send(outward);
  }
}

/** Validates an inbound HTTP build request and dispatches it through a portable build coordinator. */
export async function runBuildRequest(
  ...args: [coordinator: IBuildCoordinator, version: string, request: Request, admission: ICallerFetch]
): Promise<Response> {
  const [coordinator, version, request, admission] = args;
  const path = new URL(request.url).pathname;
  if (request.method !== 'POST' || !['/build', '/build-sources'].includes(path)) {
    return new Response(null, { status: 403 });
  }
  const body = await request.arrayBuffer();
  return coordinator.run({ path: path as IBuilderJob['path'], version, body }, admission);
}
