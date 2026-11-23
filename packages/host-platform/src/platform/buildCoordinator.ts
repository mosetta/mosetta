import type { ICallerFetch } from '@mosetta/server-action/core';

/** Build request payload dispatched to a build coordinator (container, worker, or remote service). */
export interface IBuilderJob {
  readonly path: '/build' | '/build-sources';
  readonly version: string;
  readonly body: ArrayBuffer;
}

/** Portable build coordinator port behind Layer 1 implementations (e.g. Cloudflare Builder DO). */
export interface IBuildCoordinator {
  run(job: IBuilderJob, admission: ICallerFetch): Promise<Response>;
}
