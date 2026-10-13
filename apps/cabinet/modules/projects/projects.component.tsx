// The cabinet: a signed-in person's sites, and a new one. The platform's Worker answers both itself
// (/__mosetta__/projects): the registry and the buckets stay there, no module code holds them.
// Client-rendered: the answer depends on the person's session, which the browser carries.
// Where to sign in and out is the HOST's knowledge (/__mosetta__/project names its sign-in
// service, as it does for the workbench): this block names no domain, so it works unchanged on
// prod, on stage and on any installation; which way the person signs in is the sign-in
// service's own default.
//
// Each site wears a MOSAIC — a 4×4 pattern of tiles drawn from its name (@mosetta/ui): mosetta
// builds pages from blocks the way a mosaic is laid from tiles; the pattern makes a site
// recognisable at a glance and never changes while its name does not.
//
// A card stays COMPACT: the site, its doors (the editor, the site) and its settings — what a site
// can be set grows (distributions, its own domain, …) on a page of its own (the site block).
import { useCallback, useState } from 'react';
import type { FormEvent } from 'react';
import { defineComponentModule, Link } from '@mosetta/react';
import { Mosaic } from '@mosetta/ui';
import { API, PROBLEMS, settingsPath, SignIn, STATUS_LABEL, TopBar, useAccount } from './cabinet';
import type { IAccount, IProject } from './cabinet';
import './projects.styles.css';

function Loading() {
  return (
    <div className="cab-grid"
         aria-busy="true"
         aria-label="Loading your sites">
      {[0, 1, 2].map((i) => <div key={i}
                                 className="cab-card cab-card--ghost" />)}
    </div>
  );
}

function SiteCard({ site }: { site: IProject }) {
  const live = site.status === 'active';
  const published = site.publicOrigin ? site.publicOrigin.replace(/^https:\/\//, '') : null;
  return (
    <article className="cab-card"
             data-project={site.host}>
      <div className="cab-card__head">
        <Mosaic seed={site.subdomain}
                size={44} />
        <div className="cab-card__title">
          <div className="cab-card__name-row">
            <h2 className="cab-card__name">{site.subdomain}</h2>
            <span className="cab-chip">{site.role}</span>
          </div>
          <span className="cab-card__host">{site.host}</span>
        </div>
      </div>
      {!live && <p className="cab-card__status">{STATUS_LABEL[site.status]}</p>}
      {published && (
        <p className="cab-card__note">Published at <span className="cab-mono">{published}</span></p>
      )}
      <div className="cab-card__actions">
        {live && (
          <>
            <a className="cab-button cab-button--primary"
               href={`https://${site.host}/workbench`}>Open the editor</a>
            <a className="cab-button"
               href={`https://${site.host}/`}>Open the site</a>
          </>
        )}
        <Link className="cab-button cab-button--quiet"
              data-test-id="site-settings-link"
              href={settingsPath(site)}>Settings</Link>
      </div>
    </article>
  );
}

function NewSite({ account, onCreated }: { account: IAccount; onCreated: (account: IAccount) => void }) {
  const [subdomain, setSubdomain] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const left = account.limit - account.owned;

  const submit = useCallback(async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      const res = await fetch(API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subdomain }) });
      const body = (await res.json()) as { account?: IAccount; error?: { code: string; message?: string } };
      if (res.ok && body.account) {
        setSubdomain('');
        onCreated(body.account);
      } else {
        const code = body.error?.code ?? `${res.status}`;
        setProblem(`${PROBLEMS[code] ?? 'The site could not be created'}${body.error?.message ? ` — ${body.error.message}` : ''}`);
      }
    } catch (e) {
      setProblem(`The site could not be created — ${String((e as Error).message ?? e)}`);
    } finally {
      // the list the answer carried is already in place: nothing stale is left to unfreeze
      setBusy(false);
    }
  }, [subdomain, onCreated]);

  if (left <= 0) {
    return (
      <p className="cab-quiet">
        {account.limit === 0 ? 'Creating sites is by invitation for now.' : `You have created all ${account.limit} of your sites.`}
      </p>
    );
  }
  return (
    <form className="cab-new"
          onSubmit={submit}
          aria-busy={busy}>
      <label className="cab-new__label"
             htmlFor="cab-new-subdomain">New site</label>
      <div className="cab-new__row">
        <div className="cab-new__address">
          <input id="cab-new-subdomain"
                 className="cab-new__input"
                 value={subdomain}
                 disabled={busy}
                 placeholder="my-site"
                 autoComplete="off"
                 spellCheck={false}
                 onChange={(e) => setSubdomain(e.target.value.toLowerCase())} />
          <span className="cab-new__domain">.{account.projectsDomain}</span>
        </div>
        <button className="cab-button cab-button--primary"
                type="submit"
                disabled={busy || !subdomain.trim()}>{busy ? 'Creating…' : 'Create the site'}</button>
      </div>
      {problem
        ? <p className="cab-new__problem"
             role="alert">{problem}</p>
        : <p className="cab-new__hint">Letters, digits and hyphens. The site starts with a home page and its editor.</p>}
    </form>
  );
}

export default defineComponentModule<Record<string, never>>({
  Component() {
    const { load, auth, setAccount } = useAccount();
    const account = load.state === 'ready' ? load.account : null;

    return (
      <div className="cab">
        <TopBar account={account}
                auth={auth} />
        <main className="cab-main">
          {load.state === 'signed-out' && <SignIn auth={auth} />}
          {load.state === 'failed' && <p className="cab-problem">Your sites could not be loaded — {load.message}. Reload the page to try again.</p>}
          {(load.state === 'loading' || account) && (
            <>
              <div className="cab-heading">
                <h1 className="cab-heading__title">Your sites</h1>
                {account && account.limit > 0 && <span className="cab-heading__count">{account.owned} of {account.limit} created</span>}
              </div>
              {account && <NewSite account={account}
                                   onCreated={setAccount} />}
              {load.state === 'loading' && <Loading />}
              {account && (account.projects.length
                ? (
                  <div className="cab-grid">
                    {account.projects.map((site) => <SiteCard key={site.id}
                                                              site={site} />)}
                  </div>
                )
                : <p className="cab-quiet">No sites yet — create the first one above.</p>)}
            </>
          )}
        </main>
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
