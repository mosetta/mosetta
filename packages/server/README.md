# @mosetta/server

> **Internal host seam:** This package is part of the Mosetta host runtime, not the public Author SDK. Direct imports from user tiles are rejected by `mosetta build` preflight and carry no semver stability guarantees for external tile authors.

The portable server runtime of mosetta: the factory gate — where a request goes, which tiles it needs,
the mosaics kept at the edge — the site lines that route and render a project's pages on the
server, and the action lines that run server actions. Consumed as TypeScript source by the hosts
that embed it. The Cloudflare `workerd` Worker entries and Durable Object shells live in
`@mosetta/workerd`.

| Entry | What it holds |
|---|---|
| `@mosetta/server/factoryGate` | `FactoryGate` |
| `@mosetta/server/worker` | portable fetch handler entry |
| `@mosetta/server/ssr`, `./render`, `./routes`, `./seo` | server rendering, routes, canonical addresses and sitemaps |
| `@mosetta/server/storeCapability`, `./storeGrant` | portable store capability contracts and grant helpers |
| `@mosetta/server/database` | portable project database grant helpers |
| `@mosetta/server/types`, `./serverTiming`, `./browserCaching`, `./mediaUpload` | the rest of the host's contract |

Hosts may supply a `TRequestExecution` callback as the final argument to `FactoryGate.fetch`.
It runs after routing selects an action or custom handler, before its isolate executes. Public
page rendering never invokes it. The target contains the resolved module and source, rather
than trusting application forwarding headers.

The callback may supply store, secret, database and caller-fetch capabilities for that invocation.
These ports travel through fresh entrypoint props; cached isolate code retains static data only.
The host remains responsible for authentication, authorization and restricting each capability.
