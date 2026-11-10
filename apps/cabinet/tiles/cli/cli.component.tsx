// THE CLI'S SIGN-IN, approved in the cabinet — `/cli/<code>`: `mosetta login` opens this page with
// the code it also shows in the terminal. The person, signed in, sees what asks to act as them and
// allows it — through the cabinet's own access module, over the registry; the CLI, polling, then
// gets its token. Nothing is approved by opening the page.
import { useEffect, useState } from 'react';
import { defineComponentSide, Link, useRouteParam } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/core';
import { ICONS, PROBLEMS, SignIn, TOKENS_PAGE, TopBar, useAccount } from '../projects/cabinet';
import { approveSignInToken, signInAskedToken } from '../access/accessCommon';
import '../projects/projects.styles.css';
import '../site/site.styles.css';
import '../tokens/tokens.styles.css';

type TAsk
  = | { state: 'loading' }
  | { state: 'gone'; message: string }
  | { state: 'asking'; label: string }
  | { state: 'allowed' };

function Approve({ code, login }: { code: string; login: string }) {
  const asked = useServerAction({ token: signInAskedToken, input: { code } });
  const allow = useServerAction({ token: approveSignInToken, start: EServerActionStart.START_MANUAL });
  const [ask, setAsk] = useState<TAsk>({ state: 'loading' });
  useEffect(() => {
    if (asked.isSuccess()) {
      const said = asked.serverData;
      if (!said.ok) setAsk({ state: 'gone', message: PROBLEMS[said.code] ?? PROBLEMS.SIGN_IN_GONE });
      else setAsk(said.approved ? { state: 'allowed' } : { state: 'asking', label: said.label });
    } else if (asked.isError()) setAsk({ state: 'gone', message: PROBLEMS[asked.serverError.code ?? ''] ?? asked.serverError.message ?? PROBLEMS.SIGN_IN_GONE });
  }, [asked]);
  useEffect(() => {
    if (allow.isSuccess()) setAsk(allow.serverData.ok ? { state: 'allowed' } : { state: 'gone', message: PROBLEMS[allow.serverData.code] ?? PROBLEMS.SIGN_IN_GONE });
    else if (allow.isError()) setAsk({ state: 'gone', message: PROBLEMS[allow.serverError.code ?? ''] ?? `The sign-in was not allowed — ${allow.serverError.message ?? allow.serverError.code ?? 'no answer'}` });
  }, [allow]);
  const busy = allow.isLoading();
  return (
    <section className="cab-settings__section"
             data-test-id="cab-cli"
             data-state={ask.state}>
      <h1 className="cab-settings__title">Sign in the mosetta CLI</h1>
      {ask.state === 'loading' && <div className="cab-card cab-card--ghost cab-tokens__ghost" />}
      {ask.state === 'gone' && <p className="cab-token__problem">{ask.message}</p>}
      {ask.state === 'asking' && (
        <>
          <p className="cab-settings__text">
            <strong>{ask.label}</strong>
            {` asks to act as ${login} on mosetta — to publish code, and anything else you may do. Allow it only if the terminal shows this code:`}
          </p>
          <span className="cab-cli__code">{code}</span>
          <div className="cab-cli__actions">
            <button type="button"
                    className="cab-button cab-button--primary"
                    data-test-id="cab-cli-allow"
                    disabled={busy}
                    onClick={() => allow.start?.({ code })}>
              {ICONS.key}
              Allow
            </button>
            <Link className="cab-button"
                  href="/">Cancel</Link>
          </div>
        </>
      )}
      {ask.state === 'allowed' && (
        <p className="cab-settings__text"
           data-test-id="cab-cli-allowed">
          Done — go back to the terminal. The token it got is listed among your
          {' '}
          <Link href={TOKENS_PAGE}>access tokens</Link>
          , where you can revoke it.
        </p>
      )}
    </section>
  );
}

export default defineComponentSide<Record<string, never>>({
  Component() {
    const { load, auth } = useAccount();
    const code = (useRouteParam('code') ?? '').toUpperCase();
    const account = load.state === 'ready' ? load.account : null;
    return (
      <div className="cab">
        <TopBar account={account}
                auth={auth} />
        <main className="cab-main">
          {load.state === 'signed-out' && <SignIn auth={auth} />}
          {load.state === 'failed' && <p className="cab-problem">The sign-in could not be loaded — {load.message}. Reload the page to try again.</p>}
          {load.state === 'loading' && <div className="cab-card cab-card--ghost cab-settings__ghost" />}
          {account && (
            <div className="cab-cli">
              <Approve code={code}
                       login={account.login} />
            </div>
          )}
        </main>
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
