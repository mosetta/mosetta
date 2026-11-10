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
// A card stays COMPACT: the site and its doors (the editor, the site); in its corner the settings —
// what a site can be set grows (distributions, its own domain, …) on a page of its own (the site
// block) — and, for its owner, removing it: a window that asks for the site's name typed again.
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { defineComponentSide, Link } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { EServerActionStart } from '@mosetta/server-action/core';
import { API, ICONS, PROBLEMS, settingsPath, SignIn, SiteFace, STATUS_LABEL, TopBar, useAccount } from './cabinet';
import type { IAccount, IProject } from './cabinet';
import { createSiteToken, mySitesToken, removeSiteToken } from './projectsCommon';

/** the account as the platform counts it now — the list and the limit after a site came or went */
const accountNow = async (): Promise<IAccount | null> => {
  const res = await fetch(API);
  return res.ok ? (await res.json()) as IAccount : null;
};

/** the words for a refused action: the platform's code, else what it said */
const problemOf = (code: string, message: string | undefined, fallback: string): string => `${PROBLEMS[code] ?? fallback}${message && !PROBLEMS[code] ? ` — ${message}` : ''}`;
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

/**
 * Removing a site, asked for once more: its name typed again. Everything of it goes — its pages,
 * drafts, prefabs and media — and its address stops answering at once.
 */
function RemoveSite({ site, onRemoved, onClose }: { site: IProject; onRemoved: (account: IAccount) => void; onClose: () => void }) {
  const [typed, setTyped] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const named = typed.trim().toLowerCase() === site.subdomain;
  // the cabinet's own code removes it (projects.server.ts); the account is read anew once it is gone
  const remove = useServerAction({ token: removeSiteToken, start: EServerActionStart.START_MANUAL });
  const busy = remove.isLoading();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);
  useEffect(() => {
    if (remove.isSuccess()) {
      const said = remove.serverData;
      if (said.ok) void accountNow().then((account) => account && onRemoved(account));
      else setProblem(problemOf(said.code, said.message, 'The site was not removed'));
    } else if (remove.isError()) setProblem(problemOf(remove.serverError.code, remove.serverError.message, 'The site was not removed'));
  }, [remove, onRemoved]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!named || busy) return;
    setProblem(null);
    remove.start?.({ id: site.id, confirm: typed.trim() });
  };
  return (
    <div className="cab-modal"
         role="presentation"
         onMouseDown={(event) => {
           if (event.target === event.currentTarget && !busy) onClose();
         }}>
      <form className="cab-modal__card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="cab-remove-title"
            data-test-id="site-remove-dialog"
            onSubmit={(event) => void submit(event)}>
        <h2 id="cab-remove-title"
            className="cab-modal__title">{`Delete ${site.subdomain}?`}</h2>
        <p className="cab-modal__text">
          Its pages, drafts, prefabs and media are removed, and
          {' '}
          <span className="cab-mono">{site.host}</span>
          {' '}
          stops answering at once. This cannot be undone.
        </p>
        <label className="cab-modal__label"
               htmlFor="cab-remove-name">
          Type
          {' '}
          <span className="cab-mono">{site.subdomain}</span>
          {' '}
          to confirm
        </label>
        <input id="cab-remove-name"
               className="cab-modal__input"
               data-test-id="site-remove-name"
               value={typed}
               disabled={busy}
               autoComplete="off"
               spellCheck={false}
               autoFocus
               onChange={(event) => setTyped(event.target.value)} />
        {problem ? <p className="cab-modal__problem"
                      role="alert">{problem}</p> : null}
        <div className="cab-modal__actions">
          <button type="button"
                  className="cab-button"
                  disabled={busy}
                  onClick={onClose}>Cancel</button>
          <button type="submit"
                  className="cab-button cab-button--danger"
                  data-test-id="site-remove-confirm"
                  disabled={!named || busy}>
            {busy ? 'Deleting…' : 'Delete the site'}
          </button>
        </div>
      </form>
    </div>
  );
}

function SiteCard({ site, onAccount }: { site: IProject; onAccount: (account: IAccount) => void }) {
  const live = site.status === 'active';
  const published = site.publicOrigin ? site.publicOrigin.replace(/^https:\/\//, '') : null;
  const [removing, setRemoving] = useState(false);
  return (
    <article className="cab-card"
             data-project={site.host}>
      <div className="cab-card__head">
        <SiteFace site={site}
                  size={44} />
        <div className="cab-card__title">
          <div className="cab-card__name-row">
            <h2 className="cab-card__name">{site.subdomain}</h2>
            <span className="cab-chip">{site.role}</span>
          </div>
          <span className="cab-card__host">{site.host}</span>
          {published ? (
            <span className="cab-card__published">
              Published at
              {' '}
              <span className="cab-mono">{published}</span>
            </span>
          ) : null}
        </div>
        <div className="cab-card__corner">
          <Link className="cab-icon-button"
                data-test-id="site-settings-link"
                title="Settings"
                aria-label={`Settings of ${site.subdomain}`}
                href={settingsPath(site)}>{ICONS.settings}</Link>
          {site.removable ? (
            <button type="button"
                    className="cab-icon-button cab-icon-button--danger"
                    data-test-id="site-remove"
                    title="Delete the site"
                    aria-label={`Delete ${site.subdomain}`}
                    onClick={() => setRemoving(true)}>{ICONS.remove}</button>
          ) : null}
        </div>
      </div>
      {!live && <p className="cab-card__status">{STATUS_LABEL[site.status]}</p>}
      {live && (
        <div className="cab-card__actions">
          <a className="cab-button cab-button--primary"
             href={`https://${site.host}/workbench`}>
            {ICONS.editor}
            Open the editor
          </a>
          <a className="cab-button"
             href={`https://${site.host}/`}>
            {ICONS.site}
            Open the site
          </a>
        </div>
      )}
      {removing ? <RemoveSite site={site}
                              onClose={() => setRemoving(false)}
                              onRemoved={(account) => {
                                setRemoving(false);
                                onAccount(account);
                              }} /> : null}
    </article>
  );
}

function NewSite({ account, onCreated }: { account: IAccount; onCreated: (account: IAccount) => void }) {
  const [subdomain, setSubdomain] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const left = account.limit - account.owned;
  // the cabinet's own code makes it (projects.server.ts); the account is read anew once it is there
  const create = useServerAction({ token: createSiteToken, start: EServerActionStart.START_MANUAL });
  const busy = create.isLoading();
  useEffect(() => {
    if (create.isSuccess()) {
      const said = create.serverData;
      if (said.ok) {
        setSubdomain('');
        void accountNow().then((refreshed) => refreshed && onCreated(refreshed));
      } else setProblem(problemOf(said.code, said.message, 'The site could not be created'));
    } else if (create.isError()) setProblem(problemOf(create.serverError.code, create.serverError.message, 'The site could not be created'));
  }, [create, onCreated]);
  const submit = useCallback((event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setProblem(null);
    create.start?.({ subdomain });
  }, [subdomain, busy, create]);

  if (left <= 0) return null;
  // the first card of the sites: a site to come
  return (
    <form className="cab-card cab-new"
          data-test-id="cab-new-site"
          onSubmit={submit}
          aria-busy={busy}>
      <div className="cab-new__top">
        <label className="cab-new__label"
               htmlFor="cab-new-subdomain">New site</label>
        {problem
          ? <p className="cab-new__problem"
               role="alert">{problem}</p>
          : <p className="cab-new__hint">Letters, digits and hyphens. The site starts with a home page and its editor.</p>}
      </div>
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
    </form>
  );
}

export default defineComponentSide<Record<string, never>>({
  Component() {
    const { load, auth, setAccount } = useAccount();
    const account = load.state === 'ready' ? load.account : null;
    // the sites themselves come from the site's own code reading the registry (projects.server.ts);
    // the account's list stands in where that cannot answer, and from the first change on — a site
    // created or removed is the account's word, the newest one
    const fromCode = useServerAction({ token: mySitesToken, input: {} });
    const [changed, setChanged] = useState(false);
    const onAccount = useCallback((next: IAccount) => {
      setChanged(true);
      setAccount(next);
    }, [setAccount]);
    const read = !changed && fromCode.isSuccess() && fromCode.serverData.ok ? fromCode.serverData : null;
    const sites = read?.sites ?? account?.projects ?? [];
    // the landing's way in to moving a site: its steps, after the sign-in that brought the person here
    useEffect(() => {
      if (new URLSearchParams(window.location.search).has('onboarding')) window.location.replace('/start');
    }, []);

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
                <span className="cab-heading__aside">
                  {account && account.limit > account.owned && <Link className="cab-button"
                                                                     data-test-id="cab-move-site"
                                                                     href="/start">Move a site here</Link>}
                  {account && account.limit > 0 && <span className="cab-heading__count">{account.owned} of {account.limit} created</span>}
                </span>
              </div>
              {account && account.limit <= account.owned ? (
                <p className="cab-quiet">
                  {account.limit === 0 ? 'Creating sites is by invitation for now.' : `You have created all ${account.limit} of your sites.`}
                </p>
              ) : null}
              {load.state === 'loading' && <Loading />}
              {account && (sites.length || account.limit > account.owned
                ? (
                  <div className="cab-grid"
                       data-sites-from={read ? 'code' : 'account'}
                       data-sites-took={read ? read.tookMs : undefined}>
                    <NewSite account={account}
                             onCreated={onAccount} />
                    {sites.map((site) => <SiteCard key={site.id}
                                                   site={site}
                                                   onAccount={onAccount} />)}
                  </div>
                )
                : <p className="cab-quiet">No sites yet.</p>)}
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
