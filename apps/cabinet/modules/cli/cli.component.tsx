// THE CLI'S SIGN-IN, approved in the cabinet — `/cli/<code>`: `mosetta login` opens this page with
// the code it also shows in the terminal. The person, signed in, sees what asks to act as them and
// allows it; the CLI, polling, then gets its token. Nothing is approved by opening the page.
import { useEffect, useState } from 'react';
import { defineComponentModule, Link, useRouteParam } from '@mosetta/react';
import { ICONS, PROBLEMS, SignIn, TOKENS_PAGE, TopBar, useAccount } from '../projects/cabinet';
import '../projects/projects.styles.css';
import '../site/site.styles.css';
import '../tokens/tokens.styles.css';

const SIGN_IN_API = '/__mosetta__/sign-in';

type TAsk
  = | { state: 'loading' }
  | { state: 'gone'; message: string }
  | { state: 'asking'; label: string }
  | { state: 'allowed' };

function Approve({ code, login }: { code: string; login: string }) {
  const [ask, setAsk] = useState<TAsk>({ state: 'loading' });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    fetch(`${SIGN_IN_API}/${encodeURIComponent(code)}`).then(async (res) => {
      if (!alive) return;
      const body = (await res.json().catch(() => null)) as { label?: string; approved?: boolean; error?: { code?: string } } | null;
      if (!res.ok || !body?.label) return setAsk({ state: 'gone', message: PROBLEMS[body?.error?.code ?? ''] ?? PROBLEMS.SIGN_IN_GONE });
      setAsk(body.approved ? { state: 'allowed' } : { state: 'asking', label: body.label });
    }).catch((e) => alive && setAsk({ state: 'gone', message: String((e as Error).message ?? e) }));
    return () => {
      alive = false;
    };
  }, [code]);
  const allow = async () => {
    setBusy(true);
    try {
      const res = await fetch(`${SIGN_IN_API}/${encodeURIComponent(code)}`, { method: 'POST' });
      if (res.ok) setAsk({ state: 'allowed' });
      else {
        const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
        setAsk({ state: 'gone', message: PROBLEMS[body?.error?.code ?? ''] ?? `The sign-in was not allowed (${res.status})` });
      }
    } catch (e) {
      setAsk({ state: 'gone', message: String((e as Error).message ?? e) });
    } finally {
      setBusy(false);
    }
  };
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
                    onClick={() => void allow()}>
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

export default defineComponentModule<Record<string, never>>({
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
