import { ServerActionStreamToken, ServerActionToken } from '@mosetta/server-action/core';
import type { ICaller } from '@mosetta/server-action/core';

/** what the service did on the site it was called for */
export interface IWorked {
  readonly caller: ICaller | null;
  readonly site: string;
  readonly delegated: boolean;
  readonly listed: string[];
  readonly orders: [number, unknown];
  readonly till: number;
}

export const workToken = new ServerActionToken<{}, IWorked>({ actionName: 'work' });
export const countToken = new ServerActionStreamToken<{ upTo: number }, { n: number }>({ actionName: 'count' });
