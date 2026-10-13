// A PERSON'S ACCESS TOKENS in the cabinet — `/tokens`: what lets a program act as them on the
// platform (the mosetta CLI, CI, an assistant). The platform's Worker makes and keeps them
// (/__mosetta__/tokens): a new token is shown once, in the answer that made it, and only its hash is
// kept. Client-rendered: the answer depends on the person's session.
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { defineComponentModule, Link } from '@mosetta/react';
import { ICONS, PROBLEMS, SignIn, TopBar, useAccount } from '../projects/cabinet';
import '../projects/projects.styles.css';
import '../site/site.styles.css';
import './tokens.styles.css';

const TOKENS_API = '/__mosetta__/tokens';

interface IToken {
  readonly id: string;
  readonly label: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly lastUsedAt: string | null;
}

type TList = { state: 'loading' } | { state: 'failed'; message: string } | { state: 'ready'; tokens: readonly IToken[] };

// the cabinet speaks English: dates too, whatever the browser's language
const day = (iso: string): string => new Date(iso).toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' });

async function problemOf(res: Response, doing: string): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
  return PROBLEMS[body?.error?.code ?? ''] ?? `${doing} failed (${res.status})`;
}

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
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const expired = Date.parse(token.expiresAt) <= Date.now();
  const revoke = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const res = await fetch(`${TOKENS_API}/${encodeURIComponent(token.id)}`, { method: 'DELETE' });
      if (res.ok) onRevoked(((await res.json()) as { tokens: IToken[] }).tokens);
      else setProblem(await problemOf(res, 'Revoking'));
    } catch (e) {
      setProblem(`Revoking failed — ${String((e as Error).message ?? e)}`);
    } finally {
      setBusy(false);
    }
  };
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
                  onClick={() => void revoke()}>Revoke</button>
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
  const [list, setList] = useState<TList>({ state: 'loading' });
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [made, setMade] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(TOKENS_API).then(async (res) => {
      if (!alive) return;
      if (!res.ok) return setList({ state: 'failed', message: await problemOf(res, 'Loading the tokens') });
      setList({ state: 'ready', tokens: ((await res.json()) as { tokens: IToken[] }).tokens });
    }).catch((e) => alive && setList({ state: 'failed', message: String((e as Error).message ?? e) }));
    return () => {
      alive = false;
    };
  }, []);
  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const res = await fetch(TOKENS_API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: label.trim() }),
      });
      if (!res.ok) {
        setProblem(await problemOf(res, 'Making a token'));
        return;
      }
      const body = (await res.json()) as { token: string; tokens: IToken[] };
      setMade(body.token);
      setLabel('');
      setList({ state: 'ready', tokens: body.tokens });
    } catch (e) {
      setProblem(`Making a token failed — ${String((e as Error).message ?? e)}`);
    } finally {
      setBusy(false);
    }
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
                  onSubmit={(event) => void create(event)}>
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
        {list.state === 'loading' && <div className="cab-card cab-card--ghost cab-tokens__ghost" />}
        {list.state === 'failed' && <p className="cab-token__problem">{list.message}</p>}
        {list.state === 'ready' && (list.tokens.length
          ? (
            <ul className="cab-tokens__list">
              {list.tokens.map((token) => <TokenRow key={token.id}
                                                    token={token}
                                                    onRevoked={(tokens) => setList({ state: 'ready', tokens })} />)}
            </ul>
          )
          : <p className="cab-settings__text">No tokens yet.</p>)}
      </section>
    </div>
  );
}

export default defineComponentModule<Record<string, never>>({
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
