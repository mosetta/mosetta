// The project's RESOURCES on Home: what it links from outside — the repository its site's code came
// from, the address of the site it moved away from — kept in the site's own database by the editor's
// memory module (memory.server.ts). The assistant reads them too.
import { useCallback, useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { Errors } from '@mosetta/core';
import { useServerActionCall } from '@mosetta/react/server-action';
import type { IProjectResource as IResource, TProjectMemoryResult as TResourcesChange } from '@mosetta/content';
import { linkResourceToken, listResourcesToken, unlinkResourceToken } from '../memory/memoryCommon';
import type { TResourceLink } from '../memory/memoryCommon';
import { MemoryResources } from '../memory/memoryLogic';
import { useSelectedScope } from '../workbench/selectedScope';
import { GITHUB_PARAM, rankOwnRepositories, RepositoryIcon, RepositoryPicker, SiteIcon } from './repositoryPicker';

export { rankOwnRepositories };

interface IUseResourcesState {
  readonly resources: readonly IResource[] | null;
  readonly unlink: (id: string) => Promise<string | null>;
  readonly link: (asked: TResourceLink) => Promise<string | null>;
}

/** the resources, asked once — null while asked, and where the site's code cannot keep them */
function useResources(seed?: { readonly loaded: boolean; readonly resources: readonly IResource[] }): IUseResourcesState {
  const selectedScope = useSelectedScope();
  const list = useServerActionCall(listResourcesToken, { scope: 'page' });
  const linkCall = useServerActionCall(linkResourceToken, { scope: 'page' });
  const unlinkCall = useServerActionCall(unlinkResourceToken, { scope: 'page' });
  const [resources, setResources] = useState<readonly IResource[] | null>(() => (seed?.loaded ? seed.resources : null));
  const managedBySeed = seed !== undefined;
  const seedLoaded = seed?.loaded ?? false;
  const seedResources = seed?.resources;
  useEffect(() => {
    if (managedBySeed) {
      if (seedLoaded && seedResources) setResources(seedResources);
      return undefined;
    }
    let alive = true;
    list({}).then((answer) => alive && setResources(answer.resources), () => undefined);
    return () => {
      alive = false;
    };
  }, [managedBySeed, seedLoaded, seedResources, list]);
  // a change answers with the list as it is now: the card thaws on the new list, not on a word that it went
  const change = useCallback(async (work: () => Promise<TResourcesChange>): Promise<string | null> => {
    try {
      const said = await work();
      if (!said.ok) return said.message;
      setResources((await list({})).resources);
      return null;
    } catch (error) {
      return Errors.toError(error).message || 'the site could not be reached';
    }
  }, [list]);
  return {
    resources,
    unlink: (id: string) => {
      const saved = resources?.find((one) => one.id === id);
      return saved ? change(() => unlinkCall({ target: saved.target })) : Promise.resolve('Resource changed; reload first');
    },
    link: (asked: TResourceLink) => change(() => linkCall({ scopeId: selectedScope, link: asked })),
  };
}

function ResourceRow({ resource, asking, onAsk, onKeep, onUnlink }: {
  resource: IResource;
  asking: boolean;
  onAsk: () => void;
  onKeep: () => void;
  onUnlink: () => void;
}): ReactElement {
  return (
    <li className="workbench__home-resource"
        data-test-id="workbench-home-resource"
        data-resource-kind={resource.kind}
        data-resource-id={resource.id}>
      <span className="workbench__home-resource-icon">{resource.kind === 'github' ? RepositoryIcon : SiteIcon}</span>
      <a className="workbench__home-resource-title"
         href={resource.href}
         target="_blank"
         rel="noreferrer"
         data-tooltip={`${resource.kind === 'github' ? 'The repository' : 'The site'} — linked by ${resource.addedBy.login}`}>
        {resource.title}
      </a>
      {resource.removable ? (asking ? (
        <span className="workbench__home-resource-ask">
          <button type="button"
                  className="workbench__home-resource-action workbench__home-resource-action--danger"
                  data-test-id="workbench-home-resource-unlink-yes"
                  onClick={onUnlink}>
            Unlink
          </button>
          <button type="button"
                  className="workbench__home-resource-action"
                  onClick={onKeep}>
            Keep
          </button>
        </span>
      ) : (
        <button type="button"
                className="workbench__home-resource-action workbench__home-resource-action--quiet"
                data-test-id="workbench-home-resource-unlink"
                data-tooltip={resource.kind === 'github' ? 'Unlink: the assistant no longer reads this repository' : 'Unlink: the assistant no longer knows this address'}
                onClick={onAsk}>
          Unlink
        </button>
      )) : null}
    </li>
  );
}

function SiteLinkForm({ address, onChange, onSubmit, onCancel }: {
  address: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}): ReactElement {
  return (
    <form className="workbench__home-picker workbench__home-picker--site"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit();
          }}>
      <input className="workbench__home-picker-find"
             type="text"
             inputMode="url"
             placeholder="example.com"
             aria-label="The site's address"
             data-test-id="workbench-home-site-address"
             value={address}
             onChange={(e) => onChange(e.target.value)} />
      <button type="submit"
              className="workbench__home-resource-action"
              disabled={!address.trim()}>
        Link
      </button>
      <button type="button"
              className="workbench__home-resource-action"
              onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

function ResourceAddActions({ repositories, onPick }: {
  readonly repositories: string | null;
  readonly onPick: (kind: 'repository' | 'site') => void;
}): ReactElement {
  return (
    <span className="workbench__home-resource-adds">
      {repositories ? (
        <button type="button"
                className="workbench__home-notes-edit"
                data-test-id="workbench-home-link-repository"
                onClick={() => onPick('repository')}>
          Link a repository
        </button>
      ) : null}
      <button type="button"
              className="workbench__home-notes-edit"
              data-test-id="workbench-home-link-site"
              onClick={() => onPick('site')}>
        Link a site
      </button>
    </span>
  );
}

function seedOf(initialLoaded?: boolean, initialResources?: readonly IResource[]): { readonly loaded: boolean; readonly resources: readonly IResource[] } | undefined {
  return initialLoaded !== undefined ? { loaded: initialLoaded, resources: initialResources ?? [] } : undefined;
}

/** the card — `repositories`: where the host lists the person's own repositories; null — no GitHub app here */
export function ResourcesCard({ repositories, initialLoaded, initialResources }: {
  readonly repositories: string | null;
  readonly initialLoaded?: boolean;
  readonly initialResources?: readonly IResource[];
}): ReactElement | null {
  const { resources, unlink, link } = useResources(seedOf(initialLoaded, initialResources));
  const [asking, setAsking] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [adding, setAdding] = useState<'repository' | 'site' | null>(() => (
    typeof window !== 'undefined' && new URL(window.location.href).searchParams.has(GITHUB_PARAM) ? 'repository' : null
  ));
  const [address, setAddress] = useState('');
  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(GITHUB_PARAM)) return;
    url.searchParams.delete(GITHUB_PARAM);
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }, []);
  if (!resources) return null;
  const run = async (work: () => Promise<string | null>, done?: () => void): Promise<void> => {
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
        linked to this project — the assistant reads them{working ? '\u00A0· working…' : ''}
      </span>
      {resources.length ? (
        <ul className="workbench__home-resource-list">
          {resources.map((resource) => (
            <ResourceRow key={resource.id}
                         resource={resource}
                         asking={asking === resource.id}
                         onAsk={() => setAsking(resource.id)}
                         onKeep={() => setAsking(null)}
                         onUnlink={() => void run(() => unlink(resource.id))} />
          ))}
        </ul>
      ) : (
        <p className="workbench__home-notes-empty">
          Nothing yet. Link the repository your site&apos;s code is in, or the site you are moving from — the assistant reads them when you ask it to.
        </p>
      )}
      {adding === 'repository' && repositories ? (
        <RepositoryPicker path={repositories}
                          address={oldSite}
                          linked={new Set(resources.map((r) => MemoryResources.idOf(r.link)))}
                          onClose={() => setAdding(null)}
                          onLink={(repository) => void run(() => link({ kind: 'github', fullName: repository.fullName, installationId: repository.installationId }), () => setAdding(null))} />
      ) : null}
      {adding === 'site' ? (
        <SiteLinkForm address={address}
                      onChange={setAddress}
                      onCancel={() => setAdding(null)}
                      onSubmit={() => void run(() => link({ kind: 'web', url: address }), () => {
                        setAdding(null);
                        setAddress('');
                      })} />
      ) : null}
      {adding === null ? (
        <ResourceAddActions repositories={repositories}
                            onPick={setAdding} />
      ) : null}
      {failure ? <span className="workbench__home-resource-failure">{failure}</span> : null}
    </div>
  );
}
