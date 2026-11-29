import { runWithRootRequest } from './edgeRuntimeLoader';
import { VpsRuntimeError } from './errors';
import { parsePositiveInt } from './vpsEnvConfig';
import { createVpsMainHandler } from './vpsMainWorker';
import type { IVpsEnv } from './vpsMainWorker';

interface IDenoServeRuntime {
  readonly env: {
    toObject(): Record<string, string>;
  };
  serve(options: { readonly port: number }, handler: (request: Request) => Response | Promise<Response>): unknown;
}

interface IEdgeRuntimeWaitUntil {
  waitUntil?(promise: Promise<unknown>): void;
}

const denoRuntime = (globalThis as { readonly Deno?: IDenoServeRuntime }).Deno;
if (!denoRuntime) {
  throw new VpsRuntimeError('packages/vps/src/denoEntry.ts must run inside Deno / supabase/edge-runtime');
}

const rawEnv = denoRuntime.env.toObject();
const env = rawEnv as unknown as IVpsEnv;
const port = parsePositiveInt(rawEnv.PORT ?? rawEnv.EDGE_CAP_PORT, 9000);

const edgeGlobal = (globalThis as { readonly EdgeRuntime?: IEdgeRuntimeWaitUntil }).EdgeRuntime;
const handler = createVpsMainHandler(env, {
  waitUntil: (promise) => {
    edgeGlobal?.waitUntil?.(promise);
  },
});

// Route bare host-side fetch() calls (e.g. modules.json, OIDC, internal hosts) through the
// zero-TLS loopback/S3 wrapper while keeping the underlying raw fetch captured inside the handler.
globalThis.fetch = handler.internalFetch;

denoRuntime.serve({ port }, (request) => runWithRootRequest(request, () => handler(request)));
