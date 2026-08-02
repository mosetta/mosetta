import { ServerActionToken } from '@distrojs/server-action/core';

// Shared client/server contract for the action.
export const echoToken = new ServerActionToken<{ text: string }, { echoed: string }>({
  actionName: 'echo',
});
