// A PERSON'S ACCESS TOKENS in the cabinet — `/tokens`: what lets a program act as them on the
// platform (the mosetta CLI, CI, an assistant). The cabinet's own code makes and keeps them (the
// access module, over the registry — this project's database): a new token is shown once, in the
// answer that made it, and only its hash is kept. Client-rendered: the answer depends on who asks.
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { defineComponentSide, Link } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/core';
import { ICONS, PROBLEMS, SignIn, TopBar, useAccount } from '../projects/cabinet';
import { createTokenToken, listTokensToken, revokeTokenToken } from '../access/accessCommon';
import type { IToken } from '../access/accessCommon';
import '../projects/projects.styles.css';
import '../site/site.styles.css';
import './tokens.styles.css';

// the cabinet speaks English: dates too, whatever the browser's language
const day = (iso: string): string => new Date(iso).toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' });

/** the words for a failed action: the platform's code, else what it said */
const problemOf = (error: { code?: string; message?: string }, doing: string): string => PROBLEMS[error.code ?? ''] ?? `${doing} failed — ${error.message ?? error.code ?? 'no answer'}`;

/** the token just made: shown here once — the platform keeps only its hash */
function NewToken({ token, onDone }: { token: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
    } catch { /* the field stays selectable — the person copies it by hand */ }
  };
  return (
    <div className="cab-token-new"
         data-test-id="cab-token-new">
      <p className="cab-settings__text">Copy it now — it is not shown again. Anyone who holds it acts as you.</p>
      <div className="cab-token-new__row">
        <input className="cab-token-new__value"
               readOnly
               value={token}
               aria-label="The new token"
               onFocus={(event) => event.target.select()} />
        <button type="button"
                className="cab-button"
                onClick={() => void copy()}>
          {ICONS.copy}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <button type="button"
              className="cab-button cab-token-new__done"
              onClick={onDone}>Done</button>
    </div>
  );
}

function TokenRow({ token, onRevoked }: { token: IToken; onRevoked: (tokens: readonly IToken[]) => void }) {
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const expired = Date.parse(token.expiresAt) <= Date.now();
  const revoke = useServerAction({ token: revokeTokenToken, start: EServerActionStart.START_MANUAL });
  const busy = revoke.isLoading();
  useEffect(() => {
    if (revoke.isSuccess()) {
      if (revoke.serverData.ok) onRevoked(revoke.serverData.tokens);
      else setProblem(PROBLEMS[revoke.serverData.code] ?? 'Revoking failed');
    } else if (revoke.isError()) setProblem(problemOf(revoke.serverError, 'Revoking'));
  }, [revoke, onRevoked]);
  return (
    <li className="cab-token"
        data-test-id="cab-token">
      <span className="cab-token__words">
        <span className="cab-token__label">{token.label}</span>
        <span className="cab-token__meta">
          {`Made ${day(token.createdAt)} · ${expired ? 'expired' : 'expires'} ${day(token.expiresAt)} · `}
          {token.lastUsedAt ? `last used ${day(token.lastUsedAt)}` : 'never used'}
        </span>
        {problem ? <span className="cab-token__problem"
                         role="alert">{problem}</span> : null}
      </span>
      {asking ? (
        <span className="cab-token__ask">
          <button type="button"
                  className="cab-button cab-button--danger"
                  data-test-id="cab-token-revoke-confirm"
                  disabled={busy}
                  onClick={() => {
                    setProblem(null);
                    revoke.start?.({ id: token.id });
                  }}>Revoke</button>
          <button type="button"
                  className="cab-button"
                  disabled={busy}
                  onClick={() => setAsking(false)}>Keep</button>
        </span>
      ) : (
        <button type="button"
                className="cab-icon-button cab-icon-button--danger"
                data-test-id="cab-token-revoke"
                title="Revoke this token"
                aria-label={`Revoke ${token.label}`}
                onClick={() => setAsking(true)}>
          {ICONS.remove}
        </button>
      )}
    </li>
  );
}

function Tokens() {
  // the list as the person last saw it: read once, then what each change answered with
  const list = useServerAction({ token: listTokensToken, input: {} });
  const [tokens, setTokens] = useState<readonly IToken[] | null>(null);
  useEffect(() => {
    if (list.isSuccess()) setTokens(list.serverData.tokens);
  }, [list]);
  const [label, setLabel] = useState('');
  const [made, setMade] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const create = useServerAction({ token: createTokenToken, start: EServerActionStart.START_MANUAL });
  const busy = create.isLoading();
  useEffect(() => {
    if (create.isSuccess()) {
      setMade(create.serverData.token);
      setTokens(create.serverData.tokens);
      setLabel('');
    } else if (create.isError()) setProblem(problemOf(create.serverError, 'Making a token'));
  }, [create]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setProblem(null);
    create.start?.({ label: label.trim() });
  };
  return (
    <div className="cab-tokens"
         data-test-id="cab-tokens">
      <Link className="cab-back"
            href="/">← Your sites</Link>
      <div className="cab-heading">
        <h1 className="cab-heading__title">Access tokens</h1>
      </div>
      <section className="cab-settings__section">
        <p className="cab-settings__text">
          A token lets a program act as you on mosetta: the CLI, a CI job, an assistant. In a terminal,
          {' '}
          <code className="cab-mono">mosetta login</code>
          {' '}
          makes one by itself — make one here for a program that cannot open a browser.
        </p>
        {made
          ? <NewToken token={made}
                      onDone={() => setMade(null)} />
          : (
            <form className="cab-token-form"
                  onSubmit={submit}>
              <input className="cab-token-form__input"
                     data-test-id="cab-token-label"
                     placeholder="What it is for — CI of acme/site"
                     maxLength={80}
                     value={label}
                     onChange={(event) => setLabel(event.target.value)} />
              <button type="submit"
                      className="cab-button cab-button--primary"
                      data-test-id="cab-token-create"
                      disabled={busy}>
                {ICONS.key}
                Make a token
              </button>
            </form>
          )}
        {problem ? <p className="cab-token__problem"
                      role="alert">{problem}</p> : null}
        {tokens === null && list.isError() && <p className="cab-token__problem">{problemOf(list.serverError, 'Loading the tokens')}</p>}
        {tokens === null && !list.isError() && <div className="cab-card cab-card--ghost cab-tokens__ghost" />}
        {tokens !== null && (tokens.length
          ? (
            <ul className="cab-tokens__list">
              {tokens.map((token) => <TokenRow key={token.id}
                                               token={token}
                                               onRevoked={setTokens} />)}
            </ul>
          )
          : <p className="cab-settings__text">No tokens yet.</p>)}
      </section>
    </div>
  );
}

export default defineComponentSide<Record<string, never>>({
  Component() {
    const { load, auth } = useAccount();
    const account = load.state === 'ready' ? load.account : null;
    return (
      <div className="cab">
        <TopBar account={account}
                auth={auth} />
        <main className="cab-main">
          {load.state === 'signed-out' && <SignIn auth={auth} />}
          {load.state === 'failed' && <p className="cab-problem">The tokens could not be loaded — {load.message}. Reload the page to try again.</p>}
          {load.state === 'loading' && <div className="cab-card cab-card--ghost cab-settings__ghost" />}
          {account && <Tokens />}
        </main>
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
