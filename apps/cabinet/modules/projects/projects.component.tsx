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
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { defineComponentModule, useAddToHead } from '@mosetta/react';
import { Mosaic } from '@mosetta/ui';
import './projects.styles.css';

const API = '/__mosetta__/projects';
/** the host's description of itself — its sign-in service among the rest */
const PROJECT = '/__mosetta__/project';
const FONTS = 'https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500..750&family=IBM+Plex+Mono:wght@400;500&display=swap';

interface IProject {
  readonly id: string;
  readonly subdomain: string;
  readonly host: string;
  readonly status: 'provisioning' | 'active' | 'suspended' | 'deleting';
  readonly mode: 'shared' | 'dedicated';
  readonly role: 'owner' | 'editor';
  readonly publicOrigin: string | null;
  /** the distributions it disconnected, by namespace */
  readonly disabledDistributions?: readonly string[];
}

/** a distribution of the platform — what a site's owner connects or disconnects */
interface IDistribution {
  readonly namespace: string;
  readonly title: string;
  readonly description?: string;
  readonly iconUrl?: string;
  /** the one the others are built on: always connected */
  readonly base: boolean;
}

interface IAccount {
  readonly login: string;
  readonly limit: number;
  readonly owned: number;
  readonly projectsDomain: string;
  readonly projects: readonly IProject[];
  readonly distributions?: readonly IDistribution[];
}

type TLoad = { state: 'loading' } | { state: 'signed-out' } | { state: 'failed'; message: string } | { state: 'ready'; account: IAccount };

const PROBLEMS: Record<string, string> = {
  INVALID_SUBDOMAIN: 'This address cannot be used',
  SUBDOMAIN_TAKEN: 'This address is taken',
  LIMIT_REACHED: 'You have created as many sites as you may',
  TEMPLATE_MISSING: 'New sites cannot be created right now',
  SEED_FAILED: 'The site was created but its pages were not written — create it again with the same address',
  CROSS_ORIGIN: 'The request was refused',
  SIGN_IN_REQUIRED: 'Sign in again',
  OWNER_ONLY: 'Only an owner of the site connects distributions',
  UNKNOWN_DISTRIBUTION: 'The platform has no such distribution',
  BASE_DISTRIBUTION: 'The UI kit stays connected — the others are built on it',
};

const STATUS_LABEL: Record<IProject['status'], string> = {
  provisioning: 'Being created',
  active: 'Live',
  suspended: 'Suspended',
  deleting: 'Being deleted',
};

// the mosaic every site wears comes from the base library — the workbench wears the same one
// ---- pieces ----

/** the rewrite rules a client puts in front of their domain — the shape a Vercel project takes */
function rewritesFor(host: string): string {
  const origin = `https://${host}`;
  return JSON.stringify({
    trailingSlash: false,
    rewrites: [
      { source: '/blog', destination: `${origin}/blog` },
      { source: '/blog/:path*', destination: `${origin}/blog/:path*` },
      { source: '/:lang([a-z]{2})/blog', destination: `${origin}/:lang/blog` },
      { source: '/:lang([a-z]{2})/blog/:path*', destination: `${origin}/:lang/blog/:path*` },
      { source: '/blog-sitemap.xml', destination: `${origin}/sitemap.xml` },
    ],
  }, null, 2);
}

function TopBar({ account, auth }: { account: IAccount | null; auth: string | null | undefined }) {
  return (
    <header className="cab-bar">
      <a className="cab-brand"
         href="/">
        <Mosaic seed="mosetta"
                size={22} />
        <span className="cab-brand__name">mosetta</span>
      </a>
      {account && auth && (
        <div className="cab-who">
          <Mosaic seed={account.login.toLowerCase()}
                  size={22}
                  className="cab-who__tile" />
          <span className="cab-who__login">{account.login}</span>
          <a className="cab-who__out"
             href={`${auth}/logout?return=${encodeURIComponent(`${window.location.origin}/`)}`}>Sign out</a>
        </div>
      )}
    </header>
  );
}

/** the sign-in service: undefined while the host is asked, null when it names none */
function SignIn({ auth }: { auth: string | null | undefined }) {
  return (
    <section className="cab-signin">
      <Mosaic seed="mosetta"
              size={96}
              className="cab-signin__tile" />
      <h1 className="cab-signin__title">Your sites, block by block</h1>
      <p className="cab-signin__text">Sign in to open your sites and the editor that builds their pages.</p>
      {auth === undefined
        ? null
        : auth
          ? <a className="cab-button cab-button--primary"
               href={`${auth}/start?return=${encodeURIComponent(window.location.href)}`}>Sign in</a>
          : <p className="cab-problem">Signing in is not set up for this installation.</p>}
    </section>
  );
}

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
 * The distributions a site is built with, its owner's to choose (ADR-0059). Disconnecting one has
 * its consequences at once: the editor offers its blocks no more, and its blocks leave every page
 * of the site — the card says so before the switch is turned.
 */
function SiteDistributions({ site, distributions, onAccount }: { site: IProject; distributions: readonly IDistribution[]; onAccount: (account: IAccount) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const disabled = site.disabledDistributions ?? [];
  const toggle = async (namespace: string, on: boolean) => {
    setBusy(namespace);
    setProblem(null);
    const next = on ? disabled.filter((n) => n !== namespace) : [...disabled, namespace];
    try {
      const res = await fetch(`${API}/${encodeURIComponent(site.id)}/distributions`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ disabled: next }),
      });
      const body = (await res.json()) as { account?: IAccount; error?: { code: string; message?: string } };
      if (res.ok && body.account) onAccount(body.account);
      else setProblem(PROBLEMS[body.error?.code ?? ''] ?? `The change was not saved (${res.status})`);
    } catch (e) {
      setProblem(`The change was not saved — ${String((e as Error).message ?? e)}`);
    } finally {
      setBusy(null);
    }
  };
  return (
    <details className="cab-card__more cab-distributions"
             data-test-id="site-distributions">
      <summary>{`Distributions · ${distributions.length - disabled.filter((n) => distributions.some((d) => d.namespace === n)).length} of ${distributions.length} connected`}</summary>
      <p>Turning one off takes its blocks off every page of this site at once — published or previewed — and the editor stops offering them. The pages keep them: the editor marks each one, to delete or to keep until you turn the distribution back on.</p>
      <ul className="cab-distributions__list">
        {distributions.map((d) => {
          const on = !disabled.includes(d.namespace);
          return (
            <li key={d.namespace}
                className="cab-distributions__item"
                data-distribution={d.namespace}>
              {d.iconUrl ? <img className="cab-distributions__icon"
                                src={d.iconUrl}
                                alt="" /> : null}
              <span className="cab-distributions__words">
                <span className="cab-distributions__title">{d.title}</span>
                {d.description ? <span className="cab-distributions__description">{d.description}</span> : null}
              </span>
              <label className="cab-switch"
                     title={d.base ? 'The others are built on it — it stays connected' : on ? 'Disconnect' : 'Connect'}>
                <input type="checkbox"
                       role="switch"
                       data-test-id="site-distribution-switch"
                       checked={on}
                       disabled={d.base || busy !== null}
                       onChange={(e) => void toggle(d.namespace, e.target.checked)} />
                <span className="cab-switch__track"
                      aria-hidden="true" />
              </label>
            </li>
          );
        })}
      </ul>
      {problem ? <p className="cab-distributions__problem"
                    role="alert">{problem}</p> : null}
    </details>
  );
}

function SiteCard({ site, distributions, onAccount }: { site: IProject; distributions: readonly IDistribution[]; onAccount: (account: IAccount) => void }) {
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
      {live && (
        <div className="cab-card__actions">
          <a className="cab-button cab-button--primary"
             href={`https://${site.host}/workbench`}>Open the editor</a>
          <a className="cab-button"
             href={`https://${site.host}/`}>Open the site</a>
        </div>
      )}
      {/* its distributions: a shared site's, its owner's to choose — a dedicated one has its own code */}
      {site.role === 'owner' && site.mode === 'shared' && distributions.length ? (
        <SiteDistributions site={site}
                           distributions={distributions}
                           onAccount={onAccount} />
      ) : null}
      <details className="cab-card__more">
        <summary>Serve it on your own domain</summary>
        <p>Put these rules in the Vercel project of your domain: the blog paths are then served by this site while every address stays yours.</p>
        <textarea readOnly
                  rows={12}
                  spellCheck={false}
                  value={rewritesFor(site.host)} />
      </details>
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
    const addToHead = useAddToHead();
    addToHead('cab-fonts', 'link', { rel: 'stylesheet', href: FONTS });
    const [load, setLoad] = useState<TLoad>({ state: 'loading' });
    const [auth, setAuth] = useState<string | null | undefined>(undefined);
    useEffect(() => {
      let alive = true;
      fetch(PROJECT).then(async (res) => {
        const described = res.ok ? (await res.json()) as { authOrigin?: unknown } : null;
        if (alive) setAuth(typeof described?.authOrigin === 'string' ? described.authOrigin : null);
      }).catch(() => alive && setAuth(null));
      fetch(API).then(async (res) => {
        if (!alive) return;
        if (res.status === 401) return setLoad({ state: 'signed-out' });
        if (!res.ok) return setLoad({ state: 'failed', message: `the platform answered ${res.status}` });
        setLoad({ state: 'ready', account: (await res.json()) as IAccount });
      }).catch((e) => alive && setLoad({ state: 'failed', message: String((e as Error).message ?? e) }));
      return () => {
        alive = false;
      };
    }, []);
    const onCreated = useCallback((account: IAccount) => setLoad({ state: 'ready', account }), []);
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
                                   onCreated={onCreated} />}
              {load.state === 'loading' && <Loading />}
              {account && (account.projects.length
                ? (
                  <div className="cab-grid">
                    {account.projects.map((site) => <SiteCard key={site.id}
                                                              site={site}
                                                              distributions={account.distributions ?? []}
                                                              onAccount={onCreated} />)}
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
