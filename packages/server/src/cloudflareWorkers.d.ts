// The slice of the Workers runtime module the host entrypoints use — the repository carries no
// @cloudflare/workers-types. `cloudflare:workers` is provided by workerd at run time and left
// external by the bundler.
declare module 'cloudflare:workers' {
  export abstract class WorkerEntrypoint<Env = unknown, Props = unknown> {
    protected readonly ctx: { readonly props: Props };

    protected readonly env: Env;

    constructor(ctx: unknown, env: Env);
  }

  export abstract class DurableObject<Env = unknown> {
    protected readonly ctx: unknown;

    protected readonly env: Env;

    constructor(ctx: unknown, env: Env);
  }
}
