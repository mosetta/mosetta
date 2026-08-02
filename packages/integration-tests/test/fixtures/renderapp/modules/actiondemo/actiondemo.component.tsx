import { defineComponentModule } from '@distrojs/react';
import { useServerAction } from '@distrojs/react/server-action';
import { ServerActionToken } from '@distrojs/server-action/core';
import { EServerActionStart, ServerData } from '@distrojs/server-action/client';

// The start axis under SSR: the START_FROM_SERVER query executes DURING the
// server render (the page ships with data, never 'action-loading'); the START_FROM_CLIENT query
// ships as Loading — the client mirrors it and starts the fetch after hydration.
const token = new ServerActionToken<{ q: string }, { answer: string }>({
  actionName: 'greet',
  serverModuleName: 'demo',
});

const show = (d: ServerData<{ answer: string }, { q: string }>) => d.isLoading() ? 'loading' : d.isSuccess() ? d.serverData.answer : `error:${d.isError() ? d.serverError.code : '?'}`;

export default defineComponentModule<{}>({
  Component() {
    const server = useServerAction({ token, input: { q: 'ssr' }, start: EServerActionStart.START_FROM_SERVER });
    const client = useServerAction({ token, input: { q: 'client' } }); // default START_FROM_CLIENT
    return (
      <div className="actiondemo-box">
        <span>{server.isLoading() ? 'action-loading'
          : server.isSuccess() ? `action-answer=${server.serverData.answer}`
            : `action-error=${server.isError() ? server.serverError.code : 'unknown'}`}</span>
        <span>{`client-action=${show(client)}`}</span>
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
