# @mosetta/server

The factory of mosetta for workerd: the factory gate — where a request goes, which tiles it needs,
the mosaics kept at the edge — the site lines that route and render a project's pages on the
server, the action lines that run server actions, and the development worker `mosetta dev` runs.
Consumed as TypeScript source by the hosts that embed it.

| Entry | What it holds |
|---|---|
| `@mosetta/server/factoryGate` | `FactoryGate` |
| `@mosetta/server/worker`, `./devWorker` | the Worker entries |
| `@mosetta/server/ssr`, `./render`, `./routes`, `./seo` | server rendering, routes, canonical addresses and sitemaps |
| `@mosetta/server/storeCapability` | stores handed to a line as capabilities, never as keys |
| `@mosetta/server/types`, `./serverTiming`, `./browserCaching`, `./mediaUpload` | the rest of the host's contract |

Hosts may supply a `TRequestExecution` callback as the final argument to `FactoryGate.fetch`.
It runs after routing selects an action or custom handler, before its isolate executes. Public
page rendering never invokes it. The target contains the resolved module and source, rather
than trusting application forwarding headers.

The callback may supply store, secret, database and caller-fetch capabilities for that invocation.
These ports travel through fresh entrypoint props; cached isolate code retains static data only.
The host remains responsible for authentication, authorization and restricting each capability.
