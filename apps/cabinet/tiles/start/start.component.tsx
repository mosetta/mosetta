// MOVING A SITE IN — `/start`, where the landing's "move your site" leads: three answers (where the
// site is now, what it is about, its address here), then a new site whose workbench opens with the
// assistant already building a first version of it. The answers ride along with the new site
// (`onboarding` of /__mosetta__/projects): they wait in its own content until its workbench takes
// them, so nothing in an address can set an assistant to work. Client-rendered: the answer depends
// on the person's session, which the browser carries.
import { useState } from 'react';
import type { FormEvent } from 'react';
import { defineComponentSide, Link } from '@mosetta/react';
import { API, PROBLEMS, SignIn, TopBar, useAccount } from '../projects/cabinet';
import type { IAccount } from '../projects/cabinet';
import { addressFrom } from './startAddress';
import '../projects/projects.styles.css';
import './start.styles.css';

/** what was typed in the address bar the person came with — the landing may pass the site along */
const cameWith = (name: string): string => {
  try {
    return new URLSearchParams(window.location.search).get(name) ?? '';
  } catch {
    return '';
  }
};

function Steps({ account }: { account: IAccount }) {
  const [from, setFrom] = useState(() => cameWith('from'));
  const [about, setAbout] = useState('');
  const [subdomain, setSubdomain] = useState(() => addressFrom(cameWith('from')));
  // the address follows the site's until the person writes one of their own
  const [named, setNamed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const left = account.limit - account.owned;
  const ready = Boolean(subdomain.trim()) && Boolean(from.trim() || about.trim());

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const res = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subdomain: subdomain.trim(), onboarding: { from: from.trim(), about: about.trim() } }),
      });
      const body = (await res.json()) as { workbench?: string; error?: { code: string; message?: string } };
      if (res.ok && body.workbench) {
        // the page stays frozen until the workbench replaces it
        window.location.assign(body.workbench);
        return;
      }
      const code = body.error?.code ?? `${res.status}`;
      setProblem(`${PROBLEMS[code] ?? 'The site could not be created'}${body.error?.message ? ` — ${body.error.message}` : ''}`);
    } catch (e) {
      setProblem(`The site could not be created — ${String((e as Error).message ?? e)}`);
    }
    setBusy(false);
  };

  if (left <= 0) {
    return (
      <p className="cab-quiet">
        {account.limit === 0 ? 'Creating sites is by invitation for now.' : `You have created all ${account.limit} of your sites — `}
        {account.limit > 0 ? <Link href="/">open one of them</Link> : null}
      </p>
    );
  }
  return (
    <form className="start-steps"
          data-test-id="start-steps"
          aria-busy={busy}
          onSubmit={(event) => void submit(event)}>
      <fieldset className="start-step"
                disabled={busy}>
        <legend className="start-step__title"><span className="start-step__n">1</span>Where is your site now?</legend>
        <input className="start-field"
               data-test-id="start-from"
               type="url"
               inputMode="url"
               placeholder="https://example.com"
               autoComplete="url"
               spellCheck={false}
               value={from}
               onChange={(e) => {
                 setFrom(e.target.value);
                 if (!named) setSubdomain(addressFrom(e.target.value));
               }} />
        <p className="start-step__hint">Its page is read and rebuilt here from blocks. Nothing changes on your site. No site yet? Leave it empty and describe it below.</p>
      </fieldset>
      <fieldset className="start-step"
                disabled={busy}>
        <legend className="start-step__title"><span className="start-step__n">2</span>What is it about?</legend>
        <textarea className="start-field start-field--words"
                  data-test-id="start-about"
                  rows={4}
                  maxLength={2000}
                  placeholder="A language school: courses, prices and a blog. The home page and the blog matter most."
                  value={about}
                  onChange={(e) => setAbout(e.target.value)} />
        <p className="start-step__hint">A few words in any language. The assistant answers in the same one.</p>
      </fieldset>
      <fieldset className="start-step"
                disabled={busy}>
        <legend className="start-step__title"><span className="start-step__n">3</span>Its address here</legend>
        <div className="cab-new__address start-address">
          <input className="cab-new__input"
                 data-test-id="start-subdomain"
                 placeholder="my-site"
                 autoComplete="off"
                 spellCheck={false}
                 value={subdomain}
                 onChange={(e) => {
                   setNamed(true);
                   setSubdomain(e.target.value.toLowerCase());
                 }} />
          <span className="cab-new__domain">.{account.projectsDomain}</span>
        </div>
        <p className="start-step__hint">Where the new site and its editor live. Your own domain can point here later.</p>
      </fieldset>
      {problem ? <p className="cab-new__problem"
                    role="alert">{problem}</p> : null}
      <div className="start-go">
        <button className="cab-button cab-button--primary start-go__button"
                data-test-id="start-build"
                type="submit"
                disabled={!ready || busy}>{busy ? 'Creating your site…' : 'Build my prototype'}</button>
        <span className="start-go__note">The assistant builds a draft while you watch. Nothing is published until you say so.</span>
      </div>
    </form>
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
        <main className="cab-main start">
          <div className="start-head">
            <h1 className="cab-heading__title">Move your site to mosetta</h1>
            <p className="start-head__lead">Three answers, and the assistant builds a first version of your site from blocks. You see every step on the page and change what you like.</p>
          </div>
          {load.state === 'signed-out' && <SignIn auth={auth} />}
          {load.state === 'failed' && <p className="cab-problem">Your account could not be loaded — {load.message}. Reload the page to try again.</p>}
          {load.state === 'loading' && <div className="start-steps start-steps--ghost"
                                            aria-busy="true" />}
          {account && <Steps account={account} />}
        </main>
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
