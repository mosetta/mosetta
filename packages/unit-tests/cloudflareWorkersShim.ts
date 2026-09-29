// `cloudflare:workers` exists only inside workerd. A host module imported by a unit test (the
// project Worker's request handling) only needs the entrypoint base class to be defined — the
// same stand-in the CLI's node builds use.
export class WorkerEntrypoint<TEnv = unknown, TProps = unknown> {
  constructor(readonly ctx: { props: TProps }, readonly env: TEnv) {}
}
