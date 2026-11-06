import { ServerActionToken } from '@mosetta/server-action/core';

export const peekToken = new ServerActionToken<{ name: string }, { value: string | null }>({
  actionName: 'peek',
});
