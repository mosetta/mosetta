// The project's RESOURCES on Home: what it links from outside — the repository its site's code came
// from, the address of the site it moved away from — as the platform's Worker lists them to an
// editor at /__mosetta__/resources. The assistant reads them too; whoever linked one may unlink it.
// A dev server keeps none: the card is not there.
import { useCallback, useEffect, useState } from 'react';

export const RESOURCES_PATH = '/__mosetta__/resources';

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

/** the resources, asked once — null while asked, and where the platform keeps none (a dev server) */
function useResources(): { resources: IResource[] | null; unlink: (id: string) => Promise<string | null> } {
  const [resources, setResources] = useState<IResource[] | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(RESOURCES_PATH, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        if (alive && res.ok) setResources(resourcesOf(await res.json()));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  // the answer is the list without it: the card thaws on the new list, not on a word that it went
  const unlink = useCallback(async (id: string): Promise<string | null> => {
    try {
      const res = await fetch(`${RESOURCES_PATH}?id=${encodeURIComponent(id)}`, { method: 'DELETE', headers: { accept: 'application/json' } });
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      if (!res.ok) return body?.error?.message ?? `the platform answered ${res.status}`;
      setResources(resourcesOf(body) ?? []);
      return null;
    } catch {
      return 'the platform could not be reached';
    }
  }, []);
  return { resources, unlink };
}

/** the card — nothing until the list arrives, nothing where no resource is linked */
export function ResourcesCard() {
  const { resources, unlink } = useResources();
  const [asking, setAsking] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (!resources?.length) return null;
  const confirm = async (id: string) => {
    setWorking(true);
    setFailure(null);
    const failed = await unlink(id);
    setWorking(false);
    setAsking(null);
    setFailure(failed);
  };
  return (
    <div className={`workbench__home-fact workbench__home-resources${working ? ' workbench__home-resources--frozen' : ''}`}
         data-test-id="workbench-home-resources"
         data-frozen={working || undefined}
         aria-busy={working || undefined}>
      <span className="workbench__home-fact-label">
        linked to this project — the assistant reads them{working ? ' · working…' : ''}
      </span>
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
                        onClick={() => void confirm(resource.id)}>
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
      {failure ? <span className="workbench__home-resource-failure">{failure}</span> : null}
    </div>
  );
}
