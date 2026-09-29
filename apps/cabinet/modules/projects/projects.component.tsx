// The signed-in person's projects, and a new one. The platform's Worker answers both itself
// (/__distrojs__/projects): the registry and the buckets stay there, no module code holds them.
// Client-rendered: the answer depends on the person's session, which the browser carries.
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { defineComponentModule } from '@distrojs/react';
import './projects.styles.css';

const AUTH = 'https://auth.mosetta.org';
const API = '/__distrojs__/projects';

interface IProject {
  readonly id: string;
  readonly subdomain: string;
  readonly host: string;
  readonly status: 'provisioning' | 'active' | 'suspended' | 'deleting';
  readonly mode: 'shared' | 'dedicated';
  readonly role: 'owner' | 'editor';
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
  INVALID_SUBDOMAIN: 'This address is not allowed',
  SUBDOMAIN_TAKEN: 'This address is taken',
  LIMIT_REACHED: 'You have created as many projects as you may',
  TEMPLATE_MISSING: 'The platform cannot create projects right now',
  SEED_FAILED: 'The project was created but its content was not written — try again with the same address',
  CROSS_ORIGIN: 'The request was refused',
  SIGN_IN_REQUIRED: 'Sign in again',
};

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

function SignIn() {
  const here = typeof window !== 'undefined' ? window.location.href : 'https://mosetta.org/';
  return (
    <div className="cab-signin">
      <p>Sign in to see your projects.</p>
      <a className="cab-button"
         href={`${AUTH}/start?via=github&return=${encodeURIComponent(here)}`}>Sign in with GitHub</a>
    </div>
  );
}

function Card({ project }: { project: IProject }) {
  const live = project.status === 'active';
  return (
    <section className="cab-card"
             data-project={project.host}>
      <header className="cab-card__head">
        <h2 className="cab-card__title">{project.host}</h2>
        <span className={`cab-badge${project.role === 'owner' ? ' cab-badge--editor' : ''}`}>{project.role}</span>
      </header>
      {live ? null : <p className="cab-muted">Status: {project.status}</p>}
      {live && (
        <div className="cab-actions">
          <a className="cab-button"
             href={`https://${project.host}/workbench`}>Open the editor</a>
          <a className="cab-link"
             href={`https://${project.host}/`}>Open the site</a>
        </div>
      )}
      <details className="cab-rewrites">
        <summary>Rewrites for your domain (vercel.json)</summary>
        <p className="cab-muted">Put this in the project on your domain and the blog paths will be served by distro while every URL stays yours.</p>
        <textarea readOnly
                  rows={14}
                  value={rewritesFor(project.host)} />
      </details>
    </section>
  );
}

function NewProject({ account, onCreated }: { account: IAccount; onCreated: (account: IAccount) => void }) {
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
        setProblem(`${PROBLEMS[code] ?? 'Could not create the project'}${body.error?.message ? `: ${body.error.message}` : ''}`);
      }
    } catch (e) {
      setProblem(`Could not create the project: ${String((e as Error).message ?? e)}`);
    } finally {
      // the list the answer carried is already in place: nothing stale is left to unfreeze
      setBusy(false);
    }
  }, [subdomain, onCreated]);

  if (left <= 0) {
    return (
      <p className="cab-muted">
        {account.limit === 0 ? 'Creating projects is by invitation for now.' : `You own ${account.owned} of the ${account.limit} projects you may create.`}
      </p>
    );
  }
  return (
    <form className="cab-new"
          onSubmit={submit}
          aria-busy={busy}>
      <label className="cab-new__label"
             htmlFor="cab-new-subdomain">New project</label>
      <div className="cab-new__row">
        <input id="cab-new-subdomain"
               className="cab-input"
               value={subdomain}
               disabled={busy}
               placeholder="my-site"
               autoComplete="off"
               spellCheck={false}
               onChange={(e) => setSubdomain(e.target.value.toLowerCase())} />
        <span className="cab-muted">.{account.projectsDomain}</span>
        <button className="cab-button"
                type="submit"
                disabled={busy || !subdomain.trim()}>{busy ? 'Creating…' : 'Create'}</button>
      </div>
      <p className="cab-muted">{`You may create ${left} more.`}</p>
      {problem ? <p className="cab-error">{problem}</p> : null}
    </form>
  );
}

export default defineComponentModule<Record<string, never>>({
  Component() {
    const [load, setLoad] = useState<TLoad>({ state: 'loading' });
    useEffect(() => {
      let alive = true;
      fetch(API).then(async (res) => {
        if (!alive) return;
        if (res.status === 401) return setLoad({ state: 'signed-out' });
        if (!res.ok) return setLoad({ state: 'failed', message: `${res.status}` });
        setLoad({ state: 'ready', account: (await res.json()) as IAccount });
      }).catch((e) => alive && setLoad({ state: 'failed', message: String((e as Error).message ?? e) }));
      return () => {
        alive = false;
      };
    }, []);
    const onCreated = useCallback((account: IAccount) => setLoad({ state: 'ready', account }), []);

    if (load.state === 'loading') return <div className="cab-muted">Loading your projects…</div>;
    if (load.state === 'signed-out') return <SignIn />;
    if (load.state === 'failed') return <div className="cab-error">Could not load the projects: {load.message}</div>;
    const { account } = load;
    return (
      <div className="cab">
        <div className="cab-who">
          Signed in as <strong>{account.login}</strong>
          {' · '}
          <a href={`${AUTH}/logout?return=${encodeURIComponent('https://mosetta.org/')}`}>sign out</a>
        </div>
        <NewProject account={account}
                    onCreated={onCreated} />
        {account.projects.length
          ? account.projects.map((project) => <Card key={project.id}
                                                    project={project} />)
          : <p className="cab-muted">No projects yet.</p>}
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
