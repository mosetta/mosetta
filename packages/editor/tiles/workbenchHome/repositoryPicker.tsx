// Repository picker and ranking helpers for linking a person's GitHub repositories to a project.
import { useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import { MemoryResources } from '../memory/memoryLogic';

/** Back from GitHub, the address says how it went. */
export const GITHUB_PARAM = 'github';
/** Past this many, the person's repositories are searched rather than scrolled. */
const REPOSITORIES_SHOWN = 8;

export interface IOwnRepository {
  readonly fullName: string;
  readonly installationId: number;
  readonly private: boolean;
}

export interface IOwnRepositories {
  /** GitHub is connected: the platform's app reads some repository of this person's. */
  readonly connected: boolean;
  readonly repositories: readonly IOwnRepository[];
  /** The cabinet's page that connects GitHub, back here after. */
  readonly connect: string;
  /** The cabinet's way to add repositories to the app on GitHub, back here after. */
  readonly add: string;
}

export const RepositoryIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M4 2.5h7.5v9H5a1 1 0 0 0-1 1zM4 12.5a1 1 0 0 0 1 1h6.5M6.5 5h3"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinejoin="round" />
  </svg>
);

export const SiteIcon = (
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

/** This page, as GitHub's round trip comes back to it — without the word of how it went. */
const backHere = (): string => {
  const url = new URL(window.location.href);
  url.searchParams.delete(GITHUB_PARAM);
  return `${url.origin}${url.pathname}${url.search}`;
};

/** The person's repositories, those named like the site's old address first. */
export function rankOwnRepositories<T extends { fullName: string }>(repositories: readonly T[], address: string | null): T[] {
  let host = '';
  try {
    host = address ? new URL(address).hostname.replace(/^www\./, '').toLowerCase() : '';
  } catch {
    // fallback: invalid address leaves repositories in GitHub's original order
  }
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

function ConnectedRepositoryList({ own, ranked, query, linked, onQuery, onLink, onRefresh }: {
  own: IOwnRepositories;
  ranked: readonly IOwnRepository[];
  query: string;
  linked: ReadonlySet<string>;
  onQuery: (value: string) => void;
  onLink: (repository: IOwnRepository) => void;
  onRefresh: () => void;
}): ReactElement {
  const found = query.trim() ? ranked.filter((r) => r.fullName.toLowerCase().includes(query.trim().toLowerCase())) : ranked;
  const shown = query.trim() ? found : found.slice(0, REPOSITORIES_SHOWN);
  return (
    <>
      {ranked.length > REPOSITORIES_SHOWN ? (
        <input className="workbench__home-picker-find"
               type="search"
               placeholder="Find a repository"
               aria-label="Find a repository"
               value={query}
               onChange={(e) => onQuery(e.target.value)} />
      ) : null}
      <ul className="workbench__home-resource-list workbench__home-picker-list">
        {shown.map((repository) => (
          <li key={repository.fullName}
              className="workbench__home-resource">
            <span className="workbench__home-resource-icon">{RepositoryIcon}</span>
            <span className="workbench__home-resource-title">{repository.fullName}</span>
            {repository.private ? <span className="workbench__home-picker-private">private</span> : null}
            {linked.has(MemoryResources.idOf({ kind: 'github', fullName: repository.fullName, installationId: repository.installationId })) ? (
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
                onClick={onRefresh}>
          read the list again
        </button>.
      </p>
    </>
  );
}

/** The person's own repositories to link one of — or the way to connect GitHub first. */
export function RepositoryPicker({ path, address, linked, onLink, onClose }: {
  path: string;
  address: string | null;
  linked: ReadonlySet<string>;
  onLink: (repository: IOwnRepository) => void;
  onClose: () => void;
}): ReactElement {
  const [own, setOwn] = useState<IOwnRepositories | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [round, setRound] = useState(0);
  useEffect(() => {
    let alive = true;
    setOwn(null);
    setFailure(null);
    fetch(`${path}?back=${encodeURIComponent(backHere())}`, { headers: { accept: 'application/json' } })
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
        <ConnectedRepositoryList own={own}
                                 ranked={ranked}
                                 query={query}
                                 linked={linked}
                                 onQuery={setQuery}
                                 onLink={onLink}
                                 onRefresh={() => setRound((n) => n + 1)} />
      ) : null}
      <button type="button"
              className="workbench__home-resource-action workbench__home-picker-close"
              onClick={onClose}>
        Close
      </button>
    </div>
  );
}
