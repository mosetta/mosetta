// Distribution cards, specimen wall cards, detail page, and query-param state helpers.
import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { PaletteUpgradeTrigger } from './paletteUpgradeModal';
import type { ICatalogEntry, IDistributionEntry } from '@mosetta/content';
import { useComponent } from '@mosetta/react';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import { PaletteOffers } from './apiView';
import type { TLatestOf } from './blockVariants';
import { usePreviewPlan } from './componentPreview';
import type { IPaletteDraft } from './contentCommon';
import { DRAFT_VERSION_PREFIX, draftLabel, DraftVersion } from './drafts';
import { PaletteServer } from './paletteServer';
import type { IPaletteServers } from './paletteServer';
import { PaletteToggle } from './palettesSwitch';
import type { IPalettesSwitch } from './palettesSwitch';
import { STAGE_WIDTH, useScaledStage, useSeen } from './scaledStage';
import { TelemetryAlertBadge } from '../telemetryWorkspace/activeTelemetryAlerts';

/** the address parameters naming the tile palette opened, its version, and the block */
export const DISTRIBUTION_PARAM = 'palette';
export const VERSION_PARAM = 'version';
export const BLOCK_PARAM = 'block';

export interface IOpenedDistribution {
  readonly distribution: string | null;
  readonly version?: string | null;
  readonly block: string | null;
}

const readOpened = (): IOpenedDistribution => {
  if (typeof window === 'undefined') return { distribution: null, version: null, block: null };
  const search = new URLSearchParams(window.location.search);
  return { distribution: search.get(DISTRIBUTION_PARAM), version: search.get(VERSION_PARAM), block: search.get(BLOCK_PARAM) };
};

export function useOpenedDistribution(): [IOpenedDistribution, (next: IOpenedDistribution) => void] {
  const [opened, setOpened] = useState<IOpenedDistribution>(readOpened);
  useEffect(() => {
    const follow = (): void => setOpened(readOpened());
    window.addEventListener('popstate', follow);
    return () => window.removeEventListener('popstate', follow);
  }, []);
  const open = (next: IOpenedDistribution): void => {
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

function SourceLink({ href }: { href: string }): ReactElement {
  return (
    <a className="distributions__source"
       href={href}
       target="_blank"
       rel="noreferrer"
       data-test-id="distribution-source"
       onClick={(e) => e.stopPropagation()}>Repository&nbsp;↗</a>
  );
}

export function DistributionCard({ distribution, blocks, drafts, off, servedBy, onOpen }: {
  distribution: IDistributionEntry;
  blocks: number;
  drafts: number;
  off: boolean;
  servedBy: string | null;
  onOpen: () => void;
}): ReactElement {
  return (
    <button type="button"
            className={`distributions__card${off ? ' distributions__card--off' : ''}`}
            data-test-id="distribution-card"
            data-distribution={distribution.namespace}
            data-off={off || undefined}
            onClick={onOpen}>
      <span className="distributions__cover">
        {distribution.coverUrl ? (
          <img src={distribution.coverUrl}
               alt=""
               draggable={false} />
        ) : null}
      </span>
      <span className="distributions__card-body">
        <span className="distributions__card-head">
          {distribution.iconUrl ? (
            <img className="distributions__icon"
                 src={distribution.iconUrl}
                 alt=""
                 draggable={false} />
          ) : null}
          <span className="distributions__title">{distribution.title}</span>
          {off ? <span className="distributions__off-badge">Off for this site</span> : null}
          {servedBy ? (
            <span className="distributions__off-badge distributions__served-badge"
                  data-test-id="distribution-served-by"
                  data-tooltip={`Its server runs at ${servedBy}, not on this site`}>{`Server at ${servedBy}`}</span>
          ) : null}
        </span>
        {distribution.description ? <span className="distributions__description">{distribution.description}</span> : null}
        <span className="distributions__meta">
          <span className="distributions__meta-info">
            <span className="distributions__meta-token">{`${blocks}\u00A0${blocks === 1 ? 'block' : 'blocks'}`}</span>
            <span className="distributions__meta-token">{`\u00A0·\u00A0${distribution.namespace}@${distribution.version}`}</span>
            {drafts ? <span className="distributions__meta-token">{`\u00A0·\u00A0${drafts}\u00A0${drafts === 1 ? 'draft' : 'drafts'}`}</span> : null}
          </span>
          {distribution.source ? <SourceLink href={distribution.source} /> : null}
        </span>
      </span>
    </button>
  );
}

function SpecimenCard({ component, libraryRoot, latest, onOpen }: {
  component: ICatalogEntry;
  libraryRoot: string | undefined;
  latest: TLatestOf;
  onOpen: () => void;
}): ReactElement {
  const self = useComponent().reference;
  const cardRef = useRef<HTMLDivElement>(null);
  const seen = useSeen(cardRef);
  const [target] = useState(() => ({
    reference: component.id, hasEditor: component.hasEditor, base: component.base, libraryRoot, latest, anchor: { top: 0, left: 0, right: 0 },
  }));
  const plan = usePreviewPlan(seen ? target : null, self);
  const { stage, failed, scale, height } = useScaledStage(cardRef, plan.status === 'ready' ? plan.spec : null);
  const none = plan.status === 'none' || plan.status === 'failed' || (plan.status === 'ready' && failed);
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
        {component.iconUrl ? (
          <img className="distributions__block-icon"
               src={component.iconUrl}
               alt=""
               draggable={false} />
        ) : null}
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

export interface IDistributionDetailProps {
  readonly shown: IDistributionEntry;
  readonly blocks: readonly ICatalogEntry[];
  readonly deployed: readonly string[];
  readonly drafts: readonly IPaletteDraft[];
  readonly draft: IPaletteDraft | null;
  readonly off: boolean;
  readonly switches: IPalettesSwitch | null;
  readonly servers: IPaletteServers;
  readonly libraryRoot: string | undefined;
  readonly latest: TLatestOf;
  readonly onSetSwitch: (namespace: string, on: boolean) => Promise<string | null>;
  readonly onBack: () => void;
  readonly onSelectVersion: (value: string) => void;
  readonly onOpenBlock: (blockName: string) => void;
}

function DistributionVersionControl({ shown, deployed, drafts, draft, onSelectVersion }: {
  readonly shown: IDistributionEntry;
  readonly deployed: readonly string[];
  readonly drafts: readonly IPaletteDraft[];
  readonly draft: IPaletteDraft | null;
  readonly onSelectVersion: (value: string) => void;
}): ReactElement {
  if (deployed.length <= 1 && !drafts.length) return <span>{shown.version}</span>;
  const options = [
    ...drafts.map((d) => ({ value: `${DRAFT_VERSION_PREFIX}${d.id}`, label: draftLabel(d), group: 'Drafts — not released' })),
    ...deployed.map((version, i) => ({ value: version, label: i === 0 ? `${version}\u00A0· latest` : version, group: 'Released' })),
  ];
  return (
    <Select className="distributions__version"
            testId="distribution-version"
            ariaLabel={`The version of ${shown.title} to show`}
            searchable={options.length > 5}
            value={draft ? `${DRAFT_VERSION_PREFIX}${draft.id}` : shown.version}
            options={options}
            onChange={onSelectVersion} />
  );
}

export function DistributionDetailView(props: IDistributionDetailProps): ReactElement {
  const {
    shown, blocks, deployed, drafts, draft, off, switches,
    servers, libraryRoot, latest, onSetSwitch, onBack, onSelectVersion, onOpenBlock,
  } = props;
  return (
    <div className="distributions"
         data-test-id="distributions"
         data-opened={shown.namespace}>
      <div className="distributions__header">
        <button type="button"
                className="distributions__back"
                data-test-id="distributions-back"
                onClick={onBack}>← All tile palettes</button>
        <div className="distributions__header-main">
          {shown.iconUrl ? (
            <img className="distributions__icon distributions__icon--large"
                 src={shown.iconUrl}
                 alt=""
                 draggable={false} />
          ) : null}
          <div>
            <h1 className="distributions__heading">{shown.title}</h1>
            {shown.description ? <p className="distributions__lead">{shown.description}</p> : null}
            <p className="distributions__meta">
              <span>{`${blocks.length} ${blocks.length === 1 ? 'block' : 'blocks'}\u00A0· ${shown.namespace}`}</span>
              <DistributionVersionControl shown={shown}
                                          deployed={deployed}
                                          drafts={drafts}
                                          draft={draft}
                                          onSelectVersion={onSelectVersion} />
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
          {draft ? null : (
            <>
              <TelemetryAlertBadge target={{ palette: shown.namespace, version: shown.version }}
                                   testId="palette-telemetry-alert-badge" />
              <PaletteUpgradeTrigger palette={shown.namespace}
                                     version={shown.version}
                                     versions={deployed} />
            </>
          )}
          {switches ? (
            <PaletteToggle namespace={shown.namespace}
                           title={shown.title}
                           switches={switches}
                           onSet={onSetSwitch} />
          ) : null}
        </div>
        {off ? (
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
      {draft ? null : (
        <div className="distributions__server">
          <PaletteServer namespace={shown.namespace}
                         servers={servers}
                         roles={shown.workbench} />
        </div>
      )}
      {draft ? null : <PaletteOffers namespace={shown.namespace} />}
      <div className="distributions__wall"
           hidden={draft !== null}>
        {blocks.map((c) => (
          <SpecimenCard key={c.id}
                        component={c}
                        libraryRoot={libraryRoot}
                        latest={latest}
                        onOpen={() => onOpenBlock(c.reference.name)} />
        ))}
      </div>
    </div>
  );
}
