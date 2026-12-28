# @mosetta/server-action

Server actions of the mosetta protocol: server code that ships with a tile and is called from its
component side.

A tile's server side declares actions. Every action says who may call it (`authorize`), what it
takes (a zod schema) and what it does; the host vouches for the caller, the action decides:

```ts
// tiles/greeting/greeting.server.ts
import { ServerActionToken } from '@mosetta/server-action/core';
import { DiServerAction, defineServerSide, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema, IServerActionPayload } from '@mosetta/server-action/server';

export const greetToken = new ServerActionToken<{ q: string }, { answer: string }>({ actionName: 'greet' });

@DiServerAction(greetToken)
class GreetAction extends ServerAction<{ q: string }, { answer: string }> {
  authorize() {
    return true; // anyone may ask
  }

  action({ input }: IServerActionPayload<{ q: string }>) {
    return Promise.resolve({ answer: `hello ${input.q}` });
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ q: builder.string() });
  }
}

export default defineServerSide({ services: [GreetAction] });
```

The component side calls it with `useServerAction` from `@mosetta/react/server-action`; during
server rendering the same call runs on the server, so the page arrives with the data in it.

Beside the input, an action gets the block it is called from — `block: { page, node, reference,
settings, draft }`, or `null`. The browser only says which block on which page calls; the host reads
that block from the page itself, so its settings are the site author's, never the caller's.

## Streaming actions

An action that works for a while and has something to say along the way — an answer written word by
word, a build's steps — answers with a stream of events. Its token is a
`ServerActionStreamToken<TIn, TEvent>`; the server side extends `ServerStreamAction` and sends events
with `emit`:

```ts
@DiServerStreamAction(askToken, { description: 'Answers a question as it is written' })
class Ask extends ServerStreamAction<{ question: string }, { text: string }> {
  authorize({ caller }: IServerActionAccess<{ question: string }>) {
    return Boolean(caller);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ question: builder.string().min(1) });
  }

  async stream({ input, signal, emit }: IServerStreamPayload<{ question: string }, { text: string }>) {
    for await (const words of answer(input.question, { signal })) emit({ text: words });
  }
}
```

Who may call it and what it takes are decided before the stream begins — a refusal is the usual 4xx.
A throw along the way ends the stream with an error the reader gets. When the reader goes away (the
tab closed, Stop pressed) the action's `signal` aborts and it finishes cleanly; a quiet stream beats
every few seconds, so a long step keeps its connection and a reader who left is noticed. The component
side reads it with `useServerActionStream` from `@mosetta/react/server-action`; anything else with a
`fetch` — `ServerActionStreamClient.stream` from `@mosetta/server-action/client`.

## Tools and handlers

An action may offer itself as a **tool** for assistants — a description and a mark beside its
token: `@DiServerAction(token, { description: 'Orders, newest first', tool: true, readOnly: true })`.
Editors put tools on a site's MCP address; an assistant calls them as the person who signed in, and
the action's `authorize` decides as always.

A module may also hold **handlers**: code that answers a route of the site whole — a webhook, a
feed. A handler extends `ServerEndpoint`, says who may call it (`authorize`) and answers with its own
`Response` (any status, headers, a stream):

```ts
@DiServerEndpoint('feed', { description: 'The newest articles as RSS', route: '/feed.xml' })
class Feed extends ServerEndpoint {
  authorize() {
    return true;
  }

  async handle({ request, endpoint }: IServerEndpointCall) {
    return new Response(await rssOf(endpoint.settings), { headers: { 'content-type': 'application/rss+xml' } });
  }
}
```

Any action may answer at an address too — called as at its own route (the JSON body its input, a
GET's query its input); `address: { route }` beside its description offers it there.

The site's editors give a handler its route (the workbench's API) and its settings: a handler declares
them (`settings: (z) => z.object({...})` beside its description) and reads them as
`endpoint.settings`. What a module offers — its tools with their input as JSON Schema, its handlers
with their settings — its build writes into the site's catalog (`ServiceDescriber.describe`); the site lists it
at `GET /api/server-action/`.

`@mosetta/server-action/mcp` speaks the Model Context Protocol from a handler: `McpRpcDispatcher.serve(request,
server)`, and `new SiteActionToolsServer(site, options)` — a server whose tools are the site's actions,
each called with an ordinary request carrying the caller's own key. `new ActionMcpToolsServer(url, options)`
is a server whose tools are another MCP action's (a host's own tools for the site, for one), every
list and call forwarded with the caller's key; `new JoinedMcpServer(name, servers, instructions)` serves
several as one connector — the first server to name a tool serves it. A tool's answer may carry
pictures (`{ type: 'image', data, mimeType }`).

## Entry points

| Entry | What it holds |
|---|---|
| `@mosetta/server-action/server` | `defineServerSide`, `ServerAction`, `DiServerAction`, `ServerStreamAction`, `DiServerStreamAction`, `ServerEndpoint`, `DiServerEndpoint`, `DiInject`, `ZodJsonSchemaConverter`; what an action may ask for: the caller, the calling block (`BLOCK_TOKEN`), the request, the project's secrets by name (`SECRETS_TOKEN`), its stores (`PROVIDERS_TOKEN`), the site's tile hosts (`TILE_HOSTS_TOKEN`) |
| `@mosetta/server-action/client` | the browser's call of an action; `ServerActionStreamClient` — a streaming action read from anywhere with a `fetch` |
| `@mosetta/server-action/mcp` | `McpRpcDispatcher`, `SiteActionToolsServer`, `ActionMcpToolsServer`, `JoinedMcpServer`, `toolsOfOffers`, `signInFirst` — MCP from a handler |
| `@mosetta/server-action/core` | `ServerActionToken` and `ServerActionStreamToken` (shared by the server and the component side), `ServerActionStreamReader`, serialization, the caller and the calling block as the host vouches for them |

An action runs in an isolated line of the factory: its privileges are handed in, never assumed —
no store key and no secret value sits in its environment.

## Caching public results

Inject `PUBLIC_CACHE_TOKEN` from `@mosetta/server-action/server` to receive an
`IPublicCache`. For example, use `await cache.getOrCompute('categories:' + revision, 60, loadPublicCategories)`
for a JSON list shared by everyone with the same module scope. The TTL is in seconds.
Use a separate key for every data revision and shape. Never store personal data,
tokens, credentials or authorization decisions. A cache entry may be lost at any time.
The native host can coalesce concurrent misses within one process. When the host
provides no cache, reads miss, writes and deletes return false, and `getOrCompute`
runs the computation every time. Keep this computation free of side effects.
