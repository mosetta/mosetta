// THE DISTRIBUTIONS the project's blocks come from (ADR-0059): a card each — its cover, icon,
// title, what it brings and where its source lives — and, opened, its blocks as a wall of LIVE
// previews in the manner of Pinterest: each card shows the block as its editor facet declares it
// (the same `preview` the picker's bubble shows), mounted only once the card comes into sight.
//
// The workbench's list page shows this at `/workbench/distributions`; the distribution opened is
// the address's `?distribution=` — a shallow move, Back closes it.
import { useEffect, useRef, useState } from 'react';
import { useServerAction } from '@mosetta/react/server-action';
import { useComponent } from '@mosetta/react';
import type { ICatalogEntry, IDistributionEntry } from '@mosetta/content';
import { listComponentsToken } from './contentCommon';
import { PROJECT_INFO_PATH } from '../workbench/projectInfo';
import { usePreviewPlan } from './componentPreview';
import { useMountedTree } from './useMountedTree';
import './distributions.css';

/** the project's disconnected distributions, asked once per page — a change in the cabinet shows on reload */
let disabledAsked: Promise<readonly string[]> | null = null;

/**
 * The distributions the project DISCONNECTED (ADR-0059) — the editor offers their blocks no more.
 * The project's description says (`/__mosetta__/project`); a host without one disconnects nothing.
 */
export function useDisabledDistributions(): readonly string[] {
  const [disabled, setDisabled] = useState<readonly string[]>([]);
  useEffect(() => {
    disabledAsked ??= fetch(PROJECT_INFO_PATH, { headers: { accept: 'application/json' } })
      .then(async (res) => (res.ok ? (await res.json()) as { disabledDistributions?: unknown } : null))
      .then((body) => (Array.isArray(body?.disabledDistributions) ? body.disabledDistributions.filter((n): n is string => typeof n === 'string') : []))
      .catch(() => []);
    let alive = true;
    void disabledAsked.then((value) => {
      if (alive && value.length) setDisabled(value);
    });
    return () => {
      alive = false;
    };
  }, []);
  return disabled;
}

/** the address parameter naming the distribution opened */
export const DISTRIBUTION_PARAM = 'distribution';

/** the width a specimen is laid out at — the card shows it scaled to its own width */
const STAGE_WIDTH = 520;

const readOpened = (): string | null => (typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get(DISTRIBUTION_PARAM));

/** the distribution opened, kept in the address — Back and a shared link find it again */
function useOpened(): [string | null, (namespace: string | null) => void] {
  const [opened, setOpened] = useState<string | null>(readOpened);
  useEffect(() => {
    const follow = () => setOpened(readOpened());
    window.addEventListener('popstate', follow);
    return () => window.removeEventListener('popstate', follow);
  }, []);
  const open = (namespace: string | null) => {
    const url = new URL(window.location.href);
    if (namespace) url.searchParams.set(DISTRIBUTION_PARAM, namespace);
    else url.searchParams.delete(DISTRIBUTION_PARAM);
    window.history.pushState(window.history.state, '', url);
    setOpened(namespace);
  };
  return [opened, open];
}

/** the blocks a distribution offers authors — no page roots, no tools' own */
const blocksOf = (components: readonly ICatalogEntry[], d: IDistributionEntry) => components
  .filter((c) => c.reference.namespace === d.namespace && c.reference.version === d.version && !c.isRoot && !c.internal)
  .sort((a, b) => a.reference.name.localeCompare(b.reference.name));

/** a link to the source, quiet, never the card's own click */
function SourceLink({ href }: { href: string }) {
  return (
    <a className="distributions__source"
       href={href}
       target="_blank"
       rel="noreferrer"
       data-test-id="distribution-source"
       onClick={(e) => e.stopPropagation()}>Source ↗</a>
  );
}

function DistributionCard({ distribution, blocks, onOpen }: { distribution: IDistributionEntry; blocks: number; onOpen: () => void }) {
  return (
    <button type="button"
            className="distributions__card"
            data-test-id="distribution-card"
            data-distribution={distribution.namespace}
            onClick={onOpen}>
      <span className="distributions__cover">
        {distribution.coverUrl ? <img src={distribution.coverUrl}
                                      alt=""
                                      draggable={false} /> : null}
      </span>
      <span className="distributions__card-body">
        <span className="distributions__card-head">
          {distribution.iconUrl ? <img className="distributions__icon"
                                       src={distribution.iconUrl}
                                       alt=""
                                       draggable={false} /> : null}
          <span className="distributions__title">{distribution.title}</span>
        </span>
        {distribution.description ? <span className="distributions__description">{distribution.description}</span> : null}
        <span className="distributions__meta">
          <span>{`${blocks} ${blocks === 1 ? 'block' : 'blocks'} · ${distribution.namespace}@${distribution.version}`}</span>
          {distribution.source ? <SourceLink href={distribution.source} /> : null}
        </span>
      </span>
    </button>
  );
}

/**
 * One block, shown live: its declared preview mounted once the card is in sight (a wall of
 * applications all mounted at once would be paid for blocks nobody scrolls to), laid out at a
 * stage width and scaled to the card's.
 */
function SpecimenCard({ component, libraryRoot }: { component: ICatalogEntry; libraryRoot: string | undefined }) {
  const self = useComponent().reference;
  const cardRef = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const card = cardRef.current;
    if (!card || seen) return undefined;
    const view = card.ownerDocument.defaultView;
    if (!view?.IntersectionObserver) {
      setSeen(true);
      return undefined;
    }
    const watch = new view.IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
    }, { rootMargin: '200px' });
    watch.observe(card);
    return () => watch.disconnect();
  }, [seen]);
  const [target] = useState(() => ({ reference: component.id, hasEditor: component.hasEditor, libraryRoot, anchor: { top: 0, left: 0, right: 0 } }));
  const plan = usePreviewPlan(seen ? target : null, self);
  const { ref: stage, failed } = useMountedTree(plan.status === 'ready' ? plan.spec : null);
  // the stage's laid-out height, scaled — the card takes what its block takes
  const [scale, setScale] = useState(0.5);
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const card = cardRef.current;
    const element = stage.current;
    if (!card || !element || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => {
      const next = Math.min(1, card.clientWidth / STAGE_WIDTH);
      setScale(next);
      setHeight(element.scrollHeight * next);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(card);
    measure();
    return () => observer.disconnect();
  }, [stage, plan.status]);
  const none = plan.status === 'none' || plan.status === 'failed' || (plan.status === 'ready' && failed);
  return (
    <div ref={cardRef}
         className="distributions__specimen"
         data-test-id="distribution-block"
         data-component={component.id}
         data-specimen={plan.status}>
      <div className="distributions__specimen-head">
        {component.iconUrl ? <img className="distributions__block-icon"
                                  src={component.iconUrl}
                                  alt=""
                                  draggable={false} /> : null}
        <span className="distributions__block-name">{component.reference.name}</span>
      </div>
      <div className="distributions__specimen-view"
           style={{ height: none ? undefined : `${Math.max(48, height)}px` }}>
        {none ? <div className="distributions__no-preview">No preview declared</div> : null}
        <div ref={stage}
             className="distributions__stage"
             style={{ width: `${STAGE_WIDTH}px`, transform: `scale(${scale})` }} />
      </div>
    </div>
  );
}

export function DistributionsView() {
  const catalog = useServerAction({ token: listComponentsToken, input: {} });
  const [opened, open] = useOpened();
  const disabled = useDisabledDistributions();
  const components: readonly ICatalogEntry[] = catalog.isSuccess() && catalog.serverData.ok ? catalog.serverData.components : [];
  // a disconnected distribution is not this site's any more: no card
  const distributions = (catalog.isSuccess() && catalog.serverData.ok ? catalog.serverData.distributions ?? [] : [])
    .filter((d) => !d.internal && !disabled.includes(d.namespace) && blocksOf(components, d).length > 0);
  const libraryRootOf = (d: IDistributionEntry) => components.find((c) => c.isRoot
    && c.reference.namespace === d.namespace && c.reference.version === d.version)?.id;

  if (catalog.isLoading()) {
    return <div className="distributions distributions--note">Loading the distributions…</div>;
  }
  if (catalog.isError() || (catalog.isSuccess() && !catalog.serverData.ok)) {
    return <div className="distributions distributions--note">Could not read the catalog</div>;
  }
  const shown = opened ? distributions.find((d) => d.namespace === opened) : undefined;
  if (shown) {
    const blocks = blocksOf(components, shown);
    return (
      <div className="distributions"
           data-test-id="distributions"
           data-opened={shown.namespace}>
        <div className="distributions__header">
          <button type="button"
                  className="distributions__back"
                  data-test-id="distributions-back"
                  onClick={() => open(null)}>← All distributions</button>
          <div className="distributions__header-main">
            {shown.iconUrl ? <img className="distributions__icon distributions__icon--large"
                                  src={shown.iconUrl}
                                  alt=""
                                  draggable={false} /> : null}
            <div>
              <h1 className="distributions__heading">{shown.title}</h1>
              {shown.description ? <p className="distributions__lead">{shown.description}</p> : null}
              <p className="distributions__meta">
                <span>{`${blocks.length} ${blocks.length === 1 ? 'block' : 'blocks'} · ${shown.namespace}@${shown.version}`}</span>
                {shown.source ? <SourceLink href={shown.source} /> : null}
              </p>
            </div>
          </div>
        </div>
        <div className="distributions__wall">
          {blocks.map((c) => (
            <SpecimenCard key={c.id}
                          component={c}
                          libraryRoot={libraryRootOf(shown)} />
          ))}
        </div>
      </div>
    );
  }
  return (
    <div className="distributions"
         data-test-id="distributions">
      <div className="distributions__header">
        <h1 className="distributions__heading">Distributions</h1>
        <p className="distributions__lead">Where this site's blocks come from — open one to see its blocks.</p>
      </div>
      <div className="distributions__cards">
        {distributions.map((d) => (
          <DistributionCard key={d.id}
                            distribution={d}
                            blocks={blocksOf(components, d).length}
                            onOpen={() => open(d.namespace)} />
        ))}
      </div>
    </div>
  );
}
