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

## Entry points

| Entry | What it holds |
|---|---|
| `@mosetta/server-action/server` | `defineServerSide`, `ServerAction`, `DiServerAction`, `DiInject`; what an action may ask for: the caller, the calling block (`BLOCK_TOKEN`), the request, the project's secrets by name (`SECRETS_TOKEN`), its stores (`PROVIDERS_TOKEN`), the site's tile hosts (`TILE_HOSTS_TOKEN`) |
| `@mosetta/server-action/client` | the browser's call of an action |
| `@mosetta/server-action/core` | `ServerActionToken` (shared by the server and the component side), serialization, the caller and the calling block as the host vouches for them |

An action runs in an isolated line of the factory: its privileges are handed in, never assumed —
no store key and no secret value sits in its environment.
