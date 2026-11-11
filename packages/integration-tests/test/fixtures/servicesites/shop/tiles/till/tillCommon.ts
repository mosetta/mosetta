import { ServerActionToken } from '@mosetta/server-action/core';

export const openToken = new ServerActionToken<{}, { opened: boolean }>({ actionName: 'open' });
