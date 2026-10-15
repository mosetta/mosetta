// `cloudflare:workers` exists only inside workerd. A host module imported by a unit test (the
// project Worker's request handling) only needs the base classes to be defined — the entrypoint is
// the same stand-in the CLI's node builds use.
export class WorkerEntrypoint<TEnv = unknown, TProps = unknown> {
  constructor(readonly ctx: { props: TProps }, readonly env: TEnv) {}
}

export class DurableObject<TEnv = unknown> {
  constructor(readonly ctx: unknown, readonly env: TEnv) {}
}
