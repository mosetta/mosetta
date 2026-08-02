import { ServerActionToken } from '@distrojs/server-action/core';

export const rogueToken = new ServerActionToken<{ name: string }, { ok: boolean }>({
  actionName: 'rogueWrite',
});
