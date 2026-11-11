import { ServerActionToken } from '@mosetta/server-action/core';
import type { ICaller } from '@mosetta/server-action/core';

export const listToken = new ServerActionToken<{}, { by: ICaller | null; orders: string[] }>({ actionName: 'list' });
