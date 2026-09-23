// The projects a signed-in person can see, each described by the project itself. The block is
// client-rendered on purpose: the projects action needs the person's session, which the browser
// carries and the server render does not.
import { defineComponentModule } from '@distrojs/react';
import { useServerAction } from '@distrojs/react/server-action';
import { projectsToken } from '../cabinet/cabinetCommon';
import type { IProjectCard } from '../cabinet/cabinetCommon';
import './projects.styles.css';

const AUTH = 'https://auth.mosetta.org';

/** the rewrite rules a client puts in front of their domain — the shape a Vercel project takes */
function rewritesFor(card: IProjectCard): string {
  const origin = `https://${card.host}`;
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

function Card({ card }: { card: IProjectCard }) {
  return (
    <section className="cab-card"
             data-project={card.host}>
      <header className="cab-card__head">
        <h2 className="cab-card__title">{card.host}</h2>
        <span className={`cab-badge${card.editor ? ' cab-badge--editor' : ''}`}>{card.editor ? 'editor' : 'read-only'}</span>
      </header>
      {card.error ? <p className="cab-error">Could not reach the project ({card.error}).</p> : null}
      <dl className="cab-facts">
        <dt>Public origin</dt>
        <dd>{card.publicOrigin || '—'}</dd>
        <dt>Published pages</dt>
        <dd>{card.pages.length}</dd>
      </dl>
      {card.pages.length > 0 && (
        <ul className="cab-routes">
          {card.pages.map((p) => <li key={p.name}><a href={`https://${card.host}${p.pattern}`}>{p.pattern}</a> <span className="cab-rev">r{p.rev}</span></li>)}
        </ul>
      )}
      <div className="cab-actions">
        {card.editor
          ? <a className="cab-button"
               href={`https://${card.host}${card.workbench}`}>Open the editor</a>
          : <span className="cab-muted">Ask the project owner to add your login to its editors.</span>}
      </div>
      <details className="cab-rewrites">
        <summary>Rewrites for your domain (vercel.json)</summary>
        <p className="cab-muted">Put this in the project on your domain and the blog paths will be served by distro while every URL stays yours.</p>
        <textarea readOnly
                  rows={14}
                  value={rewritesFor(card)} />
      </details>
    </section>
  );
}

export default defineComponentModule<Record<string, never>>({
  Component() {
    const projects = useServerAction({ token: projectsToken, input: {} });
    if (projects.isLoading()) return <div className="cab-muted">Loading your projects…</div>;
    if (projects.isError()) {
      if (projects.serverError.code === 'SIGN_IN_REQUIRED') return <SignIn />;
      return <div className="cab-error">Could not load the projects: {projects.serverError.code}</div>;
    }
    if (!projects.isSuccess()) return null;
    const data = projects.serverData;
    if (!data.ok) return <SignIn />;
    return (
      <div className="cab">
        <div className="cab-who">
          Signed in as <strong>{data.login}</strong>
          {' · '}
          <a href={`${AUTH}/logout?return=${encodeURIComponent('https://mosetta.org/')}`}>sign out</a>
        </div>
        {data.projects.length ? data.projects.map((card) => <Card key={card.host}
                                                                  card={card} />) : <p className="cab-muted">No projects yet.</p>}
      </div>
    );
  },
  defaultSettings() {
    return {};
  },
});
