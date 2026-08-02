import { ServerActionToken } from '@distrojs/server-action/core';

// page is optional in the type: zod marks any() fields optional in the schema inference, and the
// token type must match the action's createSchema inference (the runtime always sends page)
export const savePageToken = new ServerActionToken<{ name: string; page?: unknown }, { saved: boolean }>({
  actionName: 'savePage',
});
