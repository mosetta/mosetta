import { ServerActionToken } from '@mosetta/server-action/core';
import type { IBlock } from '@mosetta/server-action/core';

// Shared client/server contract for the action.
export const echoToken = new ServerActionToken<{ text: string }, { echoed: string }>({
  actionName: 'echo',
});

// The block a call came from, as the host read it — answered back.
export const whenceToken = new ServerActionToken<{}, { block: IBlock | null }>({
  actionName: 'whence',
});
