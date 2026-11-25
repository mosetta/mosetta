// THE DISTRIBUTIONS the project's blocks come from (ADR-0059): a card each — its cover, icon,
// title, what it brings and where its source lives — and, opened, its blocks as a wall of LIVE
// previews in the manner of Pinterest: each card shows the block as its editor facet declares it
// (the same `preview` the picker's bubble shows), mounted only once the card comes into sight.
// A block's card opens the block's own page (blockPage.tsx, ADR-0060): its playground and variants.
//
// The workbench's list page shows this at `/workbench/palettes`; the distribution opened is
// the address's `?palette=`, the block `&block=` — shallow moves, Back goes back up. A site's own
// palette has DRAFTS too (drafts.tsx): versions that are no release, in the version menu after the
// released ones. Where a palette's SERVER runs (paletteServer.tsx, ADR-0090) — on this site as its
// code, or at the site that publishes it — its card says, and its page tells the rest; a palette
// from another site is added here too (`/workbench/palettes/new`).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useServerAction } from '@mosetta/react/server-action';
import { useComponent, useDi } from '@mosetta/react';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { SERVER_DATA_MANAGER } from '@mosetta/server-action/client';
import { compareVersions } from '@mosetta/content';
import type { ICatalogEntry, IDistributionEntry } from '@mosetta/content';
import { listComponentsToken, paletteDraftsToken } from './contentCommon';
import type { IPaletteDrafts } from './contentCommon';
import { DRAFT_VERSION_PREFIX, DraftVersion, draftLabel } from './drafts';
import { TooltipHost } from './tooltips';
import { useDisabledDistributions } from './disconnected';
import { usePreviewPlan } from './componentPreview';
import { latestIn } from './blockVariants';
import type { TLatestOf } from './blockVariants';
import { STAGE_WIDTH, useScaledStage, useSeen } from './scaledStage';
import { BlockPage } from './blockPage';
import { catalogVersions } from './catalogVersions';
import { PaletteToggle, usePalettesSwitch } from './palettesSwitch';
import { PaletteOffers } from './apiView';
import { AddPaletteButton, PalettesNotAdded, PaletteServer, servedFrom, takenPalettes, usePaletteServers } from './paletteServer';
import type { IPaletteServers } from './paletteServer';
import { NewTileAction } from './newTileModal';
import './distributions.css';

const NO_ENTRIES: readonly ICatalogEntry[] = [];
const NO_DISTRIBUTIONS: readonly IDistributionEntry[] = [];
const NO_DRAFTS: readonly IPaletteDrafts[] = [];

/** the address parameters naming the tile palette opened, its version, and the block */
export const DISTRIBUTION_PARAM = 'palette';
export const VERSION_PARAM = 'version';
export const BLOCK_PARAM = 'block';

interface IOpened {
  readonly distribution: string | null;
  /** a version other than the latest, or null — the latest */
  readonly version?: string | null;
  readonly block: string | null;
}

const readOpened = (): IOpened => {
  if (typeof window === 'undefined') return { distribution: null, version: null, block: null };
  const search = new URLSearchParams(window.location.search);
  return { distribution: search.get(DISTRIBUTION_PARAM), version: search.get(VERSION_PARAM), block: search.get(BLOCK_PARAM) };
};

/** what is opened, kept in the address — Back and a shared link find it again */
function useOpened(): [IOpened, (next: IOpened) => void] {
  const [opened, setOpened] = useState<IOpened>(readOpened);
  useEffect(() => {
    const follow = () => setOpened(readOpened());
    window.addEventListener('popstate', follow);
    return () => window.removeEventListener('popstate', follow);
  }, []);
  const open = (next: IOpened) => {
    const url = new URL(window.location.href);
    for (const [param, value] of [[DISTRIBUTION_PARAM, next.distribution], [VERSION_PARAM, next.version ?? null], [BLOCK_PARAM, next.block]] as const) {
      if (value) url.searchParams.set(param, value);
      else url.searchParams.delete(param);
    }
    window.history.pushState(window.history.state, '', url);
    setOpened(next);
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
       onClick={(e) => e.stopPropagation()}>Repository ↗</a>
  );
}

function DistributionCard({ distribution, blocks, drafts, off, servedBy, onOpen }: { distribution: IDistributionEntry; blocks: number; drafts: number; off: boolean; servedBy: string | null; onOpen: () => void }) {
  return (
    <button type="button"
            className={`distributions__card${off ? ' distributions__card--off' : ''}`}
            data-test-id="distribution-card"
            data-distribution={distribution.namespace}
            data-off={off || undefined}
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
          {off ? <span className="distributions__off-badge">Off for this site</span> : null}
          {servedBy ? <span className="distributions__off-badge distributions__served-badge"
                            data-test-id="distribution-served-by"
                            data-tooltip={`Its server runs at ${servedBy}, not on this site`}>{`Server at ${servedBy}`}</span> : null}
        </span>
        {distribution.description ? <span className="distributions__description">{distribution.description}</span> : null}
        <span className="distributions__meta">
          <span>{`${blocks} ${blocks === 1 ? 'block' : 'blocks'} · ${distribution.namespace}@${distribution.version}${drafts ? ` · ${drafts} ${drafts === 1 ? 'draft' : 'drafts'}` : ''}`}</span>
          {distribution.source ? <SourceLink href={distribution.source} /> : null}
        </span>
      </span>
    </button>
  );
}

/**
 * One block, shown live: its declared preview mounted once the card is in sight, laid out at a
 * stage width and scaled to the card's. The card opens the block's page.
 */
function SpecimenCard({ component, libraryRoot, latest, onOpen }: { component: ICatalogEntry; libraryRoot: string | undefined; latest: TLatestOf; onOpen: () => void }) {
  const self = useComponent().reference;
  const cardRef = useRef<HTMLDivElement>(null);
  const seen = useSeen(cardRef);
  const [target] = useState(() => ({ reference: component.id, hasEditor: component.hasEditor, libraryRoot, latest, anchor: { top: 0, left: 0, right: 0 } }));
  const plan = usePreviewPlan(seen ? target : null, self);
  const { stage, failed, scale, height } = useScaledStage(cardRef, plan.status === 'ready' ? plan.spec : null);
  const none = plan.status === 'none' || plan.status === 'failed' || (plan.status === 'ready' && failed);
  // a card, not a <button>: the block inside renders buttons and links of its own
  return (
    <div ref={cardRef}
         className="distributions__specimen"
         role="link"
         tabIndex={0}
         data-test-id="distribution-block"
         data-component={component.id}
         data-specimen={plan.status}
         onClick={onOpen}
         onKeyDown={(e) => {
           if (e.key === 'Enter' || e.key === ' ') {
             e.preventDefault();
             onOpen();
           }
         }}>
      <div className="distributions__specimen-head">
        {component.iconUrl ? <img className="distributions__block-icon"
                                  src={component.iconUrl}
                                  alt=""
                                  draggable={false} /> : null}
        <span className="distributions__block-name">{component.reference.name}</span>
        <span className="distributions__specimen-open"
              aria-hidden="true">Open ›</span>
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

/** a palette whose server runs at its publisher or for other sites: shown even with no blocks */
const hasServer = (servers: IPaletteServers, namespace: string): boolean => takenPalettes(servers).some((t) => t.brand === namespace)
  || servers.offered.some((o) => o.brand === namespace);

/**
 * The palettes as the catalog has them, with those whose server runs at their publisher but whose
 * blocks the catalog has not (none yet, or not composed): a card each still, named by the palette.
 */
function withServedOnly(listed: readonly IDistributionEntry[], servers: IPaletteServers): IDistributionEntry[] {
  const missing = takenPalettes(servers).filter((t) => !listed.some((d) => d.namespace === t.brand));
  return [...listed, ...missing.map((t) => ({ id: `served:${t.brand}`, namespace: t.brand, version: t.version, title: t.brand }))];
}

function Distributions() {
  const di = useDi(DI_CONTAINER_TOKEN);
  const catalog = useServerAction({ token: listComponentsToken, input: {} });
  const drafted = useServerAction({ token: paletteDraftsToken, input: {} });
  const reloadCatalog = useCallback(() => {
    if (di.hasByToken(SERVER_DATA_MANAGER)) {
      di.getByToken(SERVER_DATA_MANAGER).invalidate(['catalog']);
    }
  }, [di]);
  const palettes: readonly IPaletteDrafts[] = drafted.isSuccess() && drafted.serverData.ok ? drafted.serverData.palettes : NO_DRAFTS;
  const draftsOf = (namespace: string) => palettes.find((p) => p.palette === namespace)?.drafts ?? [];
  const [opened, open] = useOpened();
  const disabled = useDisabledDistributions();
  // where each palette's server runs — at its publisher for some (ADR-0090)
  const servers = usePaletteServers(true);
  const servedBy = (namespace: string) => servedFrom(servers, namespace);
  // which are on, and an owner's switches (the platform's palettes only)
  const { switches, set: setSwitch } = usePalettesSwitch();
  const components: readonly ICatalogEntry[] = catalog.isSuccess() && catalog.serverData.ok ? catalog.serverData.components : NO_ENTRIES;
  const every: readonly IDistributionEntry[] = catalog.isSuccess() && catalog.serverData.ok ? catalog.serverData.distributions ?? NO_DISTRIBUTIONS : NO_DISTRIBUTIONS;
  // every version deployed stays in the catalog (ADR-0061): a card per distribution, at its latest
  const versions = useMemo(() => catalogVersions(components, every), [components, every]);
  // the blocks a preview names, at the versions the site serves
  const latest = useMemo(() => latestIn(components.map((c) => c.id)), [components]);
  const latestOf = (d: IDistributionEntry) => compareVersions(d.version, versions.latest(d.namespace) ?? d.version) === 0;
  // every palette the site may take — those turned off after, dimmed: opened, one is turned on again
  const isOff = (d: IDistributionEntry) => disabled.includes(d.namespace);
  const distributions = withServedOnly(every
    .filter((d) => !d.internal && latestOf(d) && (blocksOf(components, d).length > 0 || hasServer(servers, d.namespace))), servers)
    .sort((a, b) => Number(isOff(a)) - Number(isOff(b)));
  const libraryRootOf = (d: IDistributionEntry) => components.find((c) => c.isRoot
    && c.reference.namespace === d.namespace && c.reference.version === d.version)?.id;

  if (catalog.isLoading()) {
    return <div className="distributions distributions--note">Loading the tile palettes…</div>;
  }
  if (catalog.isError() || (catalog.isSuccess() && !catalog.serverData.ok)) {
    return <div className="distributions distributions--note">Could not read the tile palettes</div>;
  }
  // the distribution opened — at the version the address names, or its latest
  const card = opened.distribution ? distributions.find((d) => d.namespace === opened.distribution) : undefined;
  // a draft picked in the version menu (`?version=draft-4`): the palette's latest beside it
  const draftN = opened.version?.startsWith(DRAFT_VERSION_PREFIX) ? Number(opened.version.slice(DRAFT_VERSION_PREFIX.length)) : null;
  const draft = card && draftN !== null ? draftsOf(card.namespace).find((d) => d.n === draftN) ?? null : null;
  const shown = card && opened.version && draftN === null ? versions.distribution(card.namespace, opened.version) ?? card : card;
  // the latest is the address without a version
  const atVersion = (version: string) => (card && compareVersions(version, card.version) !== 0 ? version : null);
  const block = shown && opened.block ? blocksOf(components, shown).find((c) => c.reference.name === opened.block) : undefined;
  if (shown && block) {
    return (
      <BlockPage key={block.id}
                 component={block}
                 distribution={shown}
                 components={components}
                 libraryRoot={libraryRootOf(shown)}
                 onBack={() => open({ distribution: shown.namespace, version: atVersion(shown.version), block: null })} />
    );
  }
  if (shown) {
    const blocks = blocksOf(components, shown);
    const deployed = versions.versions(shown.namespace);
    const drafts = draftsOf(shown.namespace);
    return (
      <div className="distributions"
           data-test-id="distributions"
           data-opened={shown.namespace}>
        <div className="distributions__header">
          <button type="button"
                  className="distributions__back"
                  data-test-id="distributions-back"
                  onClick={() => open({ distribution: null, block: null })}>← All tile palettes</button>
          <div className="distributions__header-main">
            {shown.iconUrl ? <img className="distributions__icon distributions__icon--large"
                                  src={shown.iconUrl}
                                  alt=""
                                  draggable={false} /> : null}
            <div>
              <h1 className="distributions__heading">{shown.title}</h1>
              {shown.description ? <p className="distributions__lead">{shown.description}</p> : null}
              <p className="distributions__meta">
                <span>{`${blocks.length} ${blocks.length === 1 ? 'block' : 'blocks'} · ${shown.namespace}`}</span>
                {deployed.length > 1 || drafts.length ? (
                  <select className="distributions__version"
                          data-test-id="distribution-version"
                          aria-label={`The version of ${shown.title} to show`}
                          value={draft ? `${DRAFT_VERSION_PREFIX}${draft.n}` : shown.version}
                          onChange={(e) => open({ distribution: shown.namespace, version: e.target.value.startsWith(DRAFT_VERSION_PREFIX) ? e.target.value : atVersion(e.target.value), block: null })}>
                    {drafts.length ? (
                      <optgroup label="Drafts — not released">
                        {drafts.map((d) => (
                          <option key={d.n}
                                  value={`${DRAFT_VERSION_PREFIX}${d.n}`}>
                            {draftLabel(d)}
                          </option>
                        ))}
                      </optgroup>
                    ) : null}
                    <optgroup label="Released">
                      {deployed.map((version, i) => (
                        <option key={version}
                                value={version}>
                          {i === 0 ? `${version} · latest` : version}
                        </option>
                      ))}
                    </optgroup>
                  </select>
                ) : <span>{shown.version}</span>}
                {shown.source ? <SourceLink href={shown.source} /> : null}
              </p>
              {shown.changes ? (
                <details className="distributions__changes"
                         data-test-id="distribution-changes">
                  <summary>{`What changed in ${shown.version}`}</summary>
                  <pre>{shown.changes}</pre>
                </details>
              ) : null}
            </div>
            {switches ? <PaletteToggle namespace={shown.namespace}
                                       title={shown.title}
                                       switches={switches}
                                       onSet={setSwitch} /> : null}
          </div>
          {isOff(shown) ? (
            <p className="distributions__off-note"
               data-test-id="distribution-off-note">
              Off for this site: its blocks show on no page, and the editor does not offer them.
            </p>
          ) : null}
        </div>
        {draft ? (
          <DraftVersion palette={shown.namespace}
                        draft={draft} />
        ) : null}
        {/* where its server runs: here, or at the site that publishes it — and what it may do here */}
        {draft ? null : (
          <div className="distributions__server">
            <PaletteServer namespace={shown.namespace}
                           servers={servers}
                           roles={shown.workbench} />
          </div>
        )}
        {/* what the palette's server code offers the site: handlers and tools to install */}
        {draft ? null : <PaletteOffers namespace={shown.namespace} />}
        <div className="distributions__wall"
             hidden={draft !== null}>
          {blocks.map((c) => (
            <SpecimenCard key={c.id}
                          component={c}
                          libraryRoot={libraryRootOf(shown)}
                          latest={latest}
                          onOpen={() => open({ distribution: shown.namespace, version: atVersion(shown.version), block: c.reference.name })} />
          ))}
        </div>
      </div>
    );
  }
  return (
    <div className="distributions"
         data-test-id="distributions">
      <div className="distributions__header distributions__header--list">
        <div>
          <h1 className="distributions__heading">Tile palettes</h1>
          <p className="distributions__lead">Where this site's blocks come from — open one to see its blocks and where its server runs.</p>
        </div>
        <div className="distributions__header-actions">
          <NewTileAction onCreated={reloadCatalog} />
          <AddPaletteButton servers={servers} />
        </div>
      </div>
      <div className="distributions__cards">
        {distributions.map((d) => (
          <DistributionCard key={d.id}
                            distribution={d}
                            blocks={blocksOf(components, d).length}
                            drafts={draftsOf(d.namespace).length}
                            off={isOff(d)}
                            servedBy={servedBy(d.namespace)}
                            onOpen={() => open({ distribution: d.namespace, block: null })} />
        ))}
      </div>
      <PalettesNotAdded servers={servers} />
    </div>
  );
}

export function DistributionsView() {
  return (
    <TooltipHost>
      <Distributions />
    </TooltipHost>
  );
}
