import { defineComponentSide } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart, ServerActionToken } from '@mosetta/server-action/core';

// The start axis under SSR: the START_FROM_SERVER query executes DURING the
// server render (the page ships with data, never 'action-loading'); the START_FROM_CLIENT query
// ships as Loading — the client mirrors it and starts the fetch after hydration.
const token = new ServerActionToken<{ q: string }, { answer: string }>({
  actionName: 'greet',
  serverModuleName: 'demo',
});

type TGreetData = ReturnType<typeof useServerAction<{ q: string }, { answer: string }>>;

const show = (d: TGreetData) => d.isLoading() ? 'loading' : d.isSuccess() ? d.serverData.answer : `error:${d.isError() ? d.serverError.code : '?'}`;

export default defineComponentSide<{}>({
  Component() {
    const server = useServerAction({ token, input: { q: 'ssr' }, start: EServerActionStart.START_FROM_SERVER, allowInPreview: true });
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
