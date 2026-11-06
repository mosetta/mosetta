// The project's RESOURCES on Home: what it links from outside — the repository its site's code came
// from, the address of the site it moved away from — as the host lists them to an editor, where it
// says it keeps them. The assistant reads them too. Any editor links more: one of their
// own repositories (GitHub is connected, or a repository added to the platform's app, in the cabinet,
// which sends them back here) or a site's address; whoever linked one may unlink it. A host that
// keeps none (a dev server) declares none: the card is not there.
import { useCallback, useEffect, useMemo, useState } from 'react';

/** back from GitHub, the address says how it went */
const GITHUB_PARAM = 'github';
/** past this many, the person's repositories are searched rather than scrolled */
const REPOSITORIES_SHOWN = 8;

export interface IResource {
  readonly id: string;
  /** github — a repository; web — a site's address */
  readonly kind: string;
  readonly title: string;
  readonly href: string;
  /** who linked it */
  readonly addedBy: string;
  readonly addedAt: string;
  /** this person linked it, and so may unlink it */
  readonly removable: boolean;
}

interface IOwnRepository {
  readonly fullName: string;
  readonly installationId: number;
  readonly private: boolean;
  readonly linked: boolean;
}

interface IOwnRepositories {
  /** GitHub is connected: the platform's app reads some repository of this person's */
  readonly connected: boolean;
  readonly repositories: readonly IOwnRepository[];
  /** the cabinet's page that connects GitHub, back here after */
  readonly connect: string;
  /** the cabinet's way to add repositories to the app on GitHub, back here after */
  readonly add: string;
}

const RepositoryIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M4 2.5h7.5v9H5a1 1 0 0 0-1 1zM4 12.5a1 1 0 0 0 1 1h6.5M6.5 5h3"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinejoin="round" />
  </svg>
);

const SiteIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <circle cx="8"
            cy="8"
            r="5.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3" />
    <path d="M2.5 8h11M8 2.5c1.6 1.6 2.2 3.4 2.2 5.5S9.6 11.9 8 13.5M8 2.5C6.4 4.1 5.8 5.9 5.8 8s.6 3.9 2.2 5.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.1" />
  </svg>
);

const resourcesOf = (body: unknown): IResource[] | null => {
  const listed = (body as { resources?: unknown } | null)?.resources;
  return Array.isArray(listed) ? listed.filter((r): r is IResource => typeof (r as IResource)?.id === 'string' && typeof (r as IResource).href === 'string') : null;
};

/** this page, as GitHub's round trip comes back to it — without the word of how it went */
const backHere = (): string => {
  const url = new URL(window.location.href);
  url.searchParams.delete(GITHUB_PARAM);
  return `${url.origin}${url.pathname}${url.search}`;
};

/** the person's repositories, those named like the site's old address first */
export function rankOwnRepositories<T extends { fullName: string }>(repositories: readonly T[], address: string | null): T[] {
  let host = '';
  try {
    host = address ? new URL(address).hostname.replace(/^www\./, '').toLowerCase() : '';
  } catch { /* no address: as GitHub listed them */ }
  const label = host.split('.')[0] ?? '';
  const score = (repository: T): number => {
    const name = repository.fullName.split('/')[1]?.toLowerCase() ?? '';
    if (!host) return 0;
    if (name === host) return 3;
    if (name.includes(host)) return 2;
    return label.length > 2 && name.includes(label) ? 1 : 0;
  };
  return [...repositories].sort((a, b) => score(b) - score(a));
}

/** the resources, asked once — null while asked, and where the platform keeps none (a dev server) */
function useResources(path: string) {
  const [resources, setResources] = useState<IResource[] | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(path, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        if (alive && res.ok) setResources(resourcesOf(await res.json()));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [path]);
  // a change answers with the list as it is now: the card thaws on the new list, not on a word that it went
  const change = useCallback(async (init: RequestInit, query = ''): Promise<string | null> => {
    try {
      const res = await fetch(`${path}${query}`, { ...init, headers: { accept: 'application/json', 'content-type': 'application/json' } });
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      if (!res.ok) return body?.error?.message ?? `the platform answered ${res.status}`;
      setResources(resourcesOf(body) ?? []);
      return null;
    } catch {
      return 'the platform could not be reached';
    }
  }, [path]);
  return {
    resources,
    unlink: (id: string) => change({ method: 'DELETE' }, `?id=${encodeURIComponent(id)}`),
    link: (body: unknown) => change({ method: 'POST', body: JSON.stringify(body) }),
  };
}

/** the person's own repositories to link one of — or the way to connect GitHub first */
function RepositoryPicker({ path, address, onLink, onClose }: { path: string; address: string | null; onLink: (repository: IOwnRepository) => void; onClose: () => void }) {
  const [own, setOwn] = useState<IOwnRepositories | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [round, setRound] = useState(0);
  useEffect(() => {
    let alive = true;
    setOwn(null);
    setFailure(null);
    fetch(`${path}/repositories?back=${encodeURIComponent(backHere())}`, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as (IOwnRepositories & { error?: { message?: string } }) | null;
        if (!alive) return;
        if (res.ok && body) setOwn(body);
        else setFailure(body?.error?.message ?? `the platform answered ${res.status}`);
      })
      .catch(() => alive && setFailure('the platform could not be reached'));
    return () => {
      alive = false;
    };
  }, [round, path]);
  const ranked = useMemo(() => rankOwnRepositories(own?.repositories ?? [], address), [own, address]);
  const found = query.trim() ? ranked.filter((r) => r.fullName.toLowerCase().includes(query.trim().toLowerCase())) : ranked;
  return (
    <div className="workbench__home-picker"
         data-test-id="workbench-home-repository-picker">
      {failure ? <span className="workbench__home-resource-failure">{failure}</span> : null}
      {!own && !failure ? <span className="workbench__home-fact-label">Reading your repositories…</span> : null}
      {own && !own.connected ? (
        <p className="workbench__home-picker-note">
          Connect GitHub to link a repository — the assistant then reads its code for every editor of this project.{' '}
          <a className="workbench__button"
             href={own.connect}
             data-test-id="workbench-home-github-connect">
            Connect GitHub
          </a>
        </p>
      ) : null}
      {own?.connected ? (
        <>
          {ranked.length > REPOSITORIES_SHOWN ? (
            <input className="workbench__home-picker-find"
                   type="search"
                   placeholder="Find a repository"
                   aria-label="Find a repository"
                   value={query}
                   onChange={(e) => setQuery(e.target.value)} />
          ) : null}
          <ul className="workbench__home-resource-list workbench__home-picker-list">
            {(query.trim() ? found : found.slice(0, REPOSITORIES_SHOWN)).map((repository) => (
              <li key={repository.fullName}
                  className="workbench__home-resource">
                <span className="workbench__home-resource-icon">{RepositoryIcon}</span>
                <span className="workbench__home-resource-title">{repository.fullName}</span>
                {repository.private ? <span className="workbench__home-picker-private">private</span> : null}
                {repository.linked ? (
                  <span className="workbench__home-picker-linked">linked</span>
                ) : (
                  <button type="button"
                          className="workbench__home-resource-action"
                          data-test-id="workbench-home-repository-link"
                          data-repository={repository.fullName}
                          onClick={() => onLink(repository)}>
                    Link
                  </button>
                )}
              </li>
            ))}
          </ul>
          {!query.trim() && found.length > REPOSITORIES_SHOWN ? (
            <span className="workbench__home-fact-label">{`…and ${found.length - REPOSITORIES_SHOWN} more — find them by name`}</span>
          ) : null}
          <p className="workbench__home-picker-note">
            Not listed? <a href={own.add}>Add it on GitHub</a>, then{' '}
            <button type="button"
                    className="workbench__home-picker-refresh"
                    onClick={() => setRound((n) => n + 1)}>
              read the list again
            </button>.
          </p>
        </>
      ) : null}
      <button type="button"
              className="workbench__home-resource-action workbench__home-picker-close"
              onClick={onClose}>
        Close
      </button>
    </div>
  );
}

/** the card — nothing until the list arrives */
/** the card — `path`: where the host keeps the project's resources */
export function ResourcesCard({ path }: { path: string }) {
  const { resources, unlink, link } = useResources(path);
  const [asking, setAsking] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // back from connecting GitHub (or adding a repository there): the list opens by itself
  const [adding, setAdding] = useState<'repository' | 'site' | null>(() => (typeof window !== 'undefined' && new URL(window.location.href).searchParams.has(GITHUB_PARAM) ? 'repository' : null));
  const [address, setAddress] = useState('');
  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(GITHUB_PARAM)) return;
    url.searchParams.delete(GITHUB_PARAM);
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }, []);
  if (!resources) return null;
  const run = async (work: () => Promise<string | null>, done?: () => void) => {
    setWorking(true);
    setFailure(null);
    const failed = await work();
    setWorking(false);
    setAsking(null);
    setFailure(failed);
    if (!failed) done?.();
  };
  const oldSite = resources.find((r) => r.kind === 'web')?.href ?? null;
  return (
    <div className={`workbench__home-fact workbench__home-resources${working ? ' workbench__home-resources--frozen' : ''}`}
         data-test-id="workbench-home-resources"
         data-frozen={working || undefined}
         aria-busy={working || undefined}>
      <span className="workbench__home-fact-label">
        linked to this project — the assistant reads them{working ? ' · working…' : ''}
      </span>
      {resources.length ? (
        <ul className="workbench__home-resource-list">
          {resources.map((resource) => (
            <li key={resource.id}
                className="workbench__home-resource"
                data-test-id="workbench-home-resource"
                data-resource-kind={resource.kind}
                data-resource-id={resource.id}>
              <span className="workbench__home-resource-icon">{resource.kind === 'github' ? RepositoryIcon : SiteIcon}</span>
              <a className="workbench__home-resource-title"
                 href={resource.href}
                 target="_blank"
                 rel="noreferrer"
                 data-tooltip={`${resource.kind === 'github' ? 'The repository' : 'The site'} — linked by ${resource.addedBy}`}>
                {resource.title}
              </a>
              {resource.removable ? (asking === resource.id ? (
                <span className="workbench__home-resource-ask">
                  <button type="button"
                          className="workbench__home-resource-action workbench__home-resource-action--danger"
                          data-test-id="workbench-home-resource-unlink-yes"
                          onClick={() => void run(() => unlink(resource.id))}>
                    Unlink
                  </button>
                  <button type="button"
                          className="workbench__home-resource-action"
                          onClick={() => setAsking(null)}>
                    Keep
                  </button>
                </span>
              ) : (
                <button type="button"
                        className="workbench__home-resource-action workbench__home-resource-action--quiet"
                        data-test-id="workbench-home-resource-unlink"
                        data-tooltip={resource.kind === 'github' ? 'Unlink: the assistant no longer reads this repository' : 'Unlink: the assistant no longer knows this address'}
                        onClick={() => setAsking(resource.id)}>
                  Unlink
                </button>
              )) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="workbench__home-notes-empty">
          Nothing yet. Link the repository your site&apos;s code is in, or the site you are moving from — the assistant reads them when you ask it to.
        </p>
      )}
      {adding === 'repository' ? (
        <RepositoryPicker path={path}
                          address={oldSite}
                          onClose={() => setAdding(null)}
                          onLink={(repository) => void run(() => link({ kind: 'github', fullName: repository.fullName, installationId: repository.installationId }), () => setAdding(null))} />
      ) : null}
      {adding === 'site' ? (
        <form className="workbench__home-picker workbench__home-picker--site"
              onSubmit={(e) => {
                e.preventDefault();
                void run(() => link({ kind: 'web', url: address }), () => {
                  setAdding(null);
                  setAddress('');
                });
              }}>
          <input className="workbench__home-picker-find"
                 type="text"
                 inputMode="url"
                 placeholder="example.com"
                 aria-label="The site's address"
                 data-test-id="workbench-home-site-address"
                 value={address}
                 onChange={(e) => setAddress(e.target.value)} />
          <button type="submit"
                  className="workbench__home-resource-action"
                  disabled={!address.trim()}>
            Link
          </button>
          <button type="button"
                  className="workbench__home-resource-action"
                  onClick={() => setAdding(null)}>
            Cancel
          </button>
        </form>
      ) : null}
      {adding === null ? (
        <span className="workbench__home-resource-adds">
          <button type="button"
                  className="workbench__home-notes-edit"
                  data-test-id="workbench-home-link-repository"
                  onClick={() => setAdding('repository')}>
            Link a repository
          </button>
          <button type="button"
                  className="workbench__home-notes-edit"
                  data-test-id="workbench-home-link-site"
                  onClick={() => setAdding('site')}>
            Link a site
          </button>
        </span>
      ) : null}
      {failure ? <span className="workbench__home-resource-failure">{failure}</span> : null}
    </div>
  );
}
