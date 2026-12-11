import { ServerActionStreamToken, ServerActionToken } from '@mosetta/server-action/core';
import type { IBlock } from '@mosetta/server-action/core';

// Shared client/server contract for the action.
export const echoToken = new ServerActionToken<{ text: string }, { echoed: string }>({
  actionName: 'echo',
});

// The block a call came from, as the host read it — answered back.
export const whenceToken = new ServerActionToken<{}, { block: IBlock | null }>({
  actionName: 'whence',
  blockContext: true,
});

// A stream: `upTo` events, a little apart.
export const countToken = new ServerActionStreamToken<{ upTo: number }, { n: number }>({
  actionName: 'count',
});

// A stream that sends one event and waits for its reader to go away — then notes it stopped.
export const waitToken = new ServerActionStreamToken<{ id: string }, { n: number }>({
  actionName: 'wait',
});

// Whether the waiting stream of `id` was told its reader went away.
export const stoppedToken = new ServerActionToken<{ id: string }, { stopped: boolean }>({
  actionName: 'stopped',
});
