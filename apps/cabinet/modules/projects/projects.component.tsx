// The cabinet: a signed-in person's sites, and a new one. The platform's Worker answers both itself
// (/__mosetta__/projects): the registry and the buckets stay there, no module code holds them.
// Client-rendered: the answer depends on the person's session, which the browser carries.
//
// Each site wears a MOSAIC — a 4×4 pattern of tiles drawn from its name. mosetta builds pages
// from blocks the way a mosaic is laid from tiles; the pattern makes a site recognisable at a glance
// and never changes while its name does not.
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { defineComponentModule, useAddToHead } from '@mosetta/react';
import './projects.styles.css';

const AUTH = 'https://auth.mosetta.org';
const API = '/__mosetta__/projects';
const FONTS = 'https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500..750&family=IBM+Plex+Mono:wght@400;500&display=swap';

interface IProject {
  readonly id: string;
  readonly subdomain: string;
  readonly host: string;
  readonly status: 'provisioning' | 'active' | 'suspended' | 'deleting';
  readonly mode: 'shared' | 'dedicated';
  readonly role: 'owner' | 'editor';
  readonly publicOrigin: string | null;
}

interface IAccount {
  readonly login: string;
  readonly limit: number;
  readonly owned: number;
  readonly projectsDomain: string;
  readonly projects: readonly IProject[];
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
};

const STATUS_LABEL: Record<IProject['status'], string> = {
  provisioning: 'Being created',
  active: 'Live',
  suspended: 'Suspended',
  deleting: 'Being deleted',
};

// ---- the mosaic ----

const TILES = ['#2f5bea', '#11a69a', '#f2b635', '#f0685a', '#7a4cc2'];

function digest(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** a name's tiles: sixteen cells, some left bare, the rest coloured — the same name, the same mosaic */
function Mosaic({ seed, size, className }: { seed: string; size: number; className?: string }) {
  const cell = size / 4;
  const gap = Math.max(1, Math.round(size / 24));
  const cells = Array.from({ length: 16 }, (_, i) => {
    const h = digest(`${seed}#${i}`);
    return h % 5 === 0 ? null : TILES[(h >>> 4) % TILES.length];
  });
  return (
    <svg className={className}
         width={size}
         height={size}
         viewBox={`0 0 ${size} ${size}`}
         aria-hidden="true">
      {cells.map((fill, i) => (
        <rect key={i}
              x={(i % 4) * cell + gap / 2}
              y={Math.floor(i / 4) * cell + gap / 2}
              width={cell - gap}
              height={cell - gap}
              rx={gap}
              fill={fill ?? 'var(--cab-bare)'} />
      ))}
    </svg>
  );
}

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

function TopBar({ account }: { account: IAccount | null }) {
  return (
    <header className="cab-bar">
      <a className="cab-brand"
         href="/">
        <Mosaic seed="mosetta"
                size={22} />
        <span className="cab-brand__name">mosetta</span>
      </a>
      {account && (
        <div className="cab-who">
          <Mosaic seed={account.login.toLowerCase()}
                  size={22}
                  className="cab-who__tile" />
          <span className="cab-who__login">{account.login}</span>
          <a className="cab-who__out"
             href={`${AUTH}/logout?return=${encodeURIComponent('https://mosetta.org/')}`}>Sign out</a>
        </div>
      )}
    </header>
  );
}

function SignIn() {
  const here = typeof window !== 'undefined' ? window.location.href : 'https://mosetta.org/';
  return (
    <section className="cab-signin">
      <Mosaic seed="mosetta"
              size={96}
              className="cab-signin__tile" />
      <h1 className="cab-signin__title">Your sites, block by block</h1>
      <p className="cab-signin__text">Sign in to open your sites and the editor that builds their pages.</p>
      <a className="cab-button cab-button--primary"
         href={`${AUTH}/start?via=github&return=${encodeURIComponent(here)}`}>Sign in with GitHub</a>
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
      {live && (
        <div className="cab-card__actions">
          <a className="cab-button cab-button--primary"
             href={`https://${site.host}/workbench`}>Open the editor</a>
          <a className="cab-button"
             href={`https://${site.host}/`}>Open the site</a>
        </div>
      )}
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
    useEffect(() => {
      let alive = true;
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
        <TopBar account={account} />
        <main className="cab-main">
          {load.state === 'signed-out' && <SignIn />}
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
