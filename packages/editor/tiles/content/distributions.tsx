/**
 * @ui-surface workbench.distributions — Tile palettes, block docs playground, palette toggle, and services status
 * @ui-case workbench.distributions.catalog-and-live-blocks — Distributions view lists tile kits as cards and shows live rendered blocks for opened kit
 * @ui-case workbench.distributions.mass-upgrade-and-rollback — Mass palette upgrade modal displays traffic-light plan, creates drafts or publishes, and previews batch rollback
 * @ui-case workbench.distributions.playground-and-toggle [browser] — Palette block docs playground opens, palette disables and re-enables cleanly, and assistant service status renders
 */
// THE DISTRIBUTIONS the project's blocks come from: cards list, opened palette view with
// specimen wall, and individual block playground view.
import { useCallback, useMemo } from 'react';
import type { ReactElement } from 'react';
import { compareVersions } from '@mosetta/content';
import type { ICatalogEntry, IDistributionEntry } from '@mosetta/content';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { useDi } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { SERVER_DATA_MANAGER } from '@mosetta/server-action/client';
import { BlockPage } from './blockPage';
import { latestIn } from './blockVariants';
import { catalogVersions } from './catalogVersions';
import { listComponentsToken, paletteDraftsToken } from './contentCommon';
import type { IPaletteDrafts } from './contentCommon';
import { useDisabledDistributions } from './disconnected';
import {
  BLOCK_PARAM,
  DISTRIBUTION_PARAM,
  DistributionCard,
  DistributionDetailView,
  useOpenedDistribution,
  VERSION_PARAM,
} from './distributionsCards';
import './distributions.css';
import { DRAFT_VERSION_PREFIX } from './drafts';
import { NewTileAction } from './newTileModal';
import { AddPaletteButton, PalettesNotAdded, servedFrom, takenPalettes, usePaletteServers } from './paletteServer';
import { ExternalTileHostsSection } from './externalTileHosts';
import type { IPaletteServers } from './paletteServer';
import { usePalettesSwitch } from './palettesSwitch';
import { TooltipHost } from './tooltips';
import { WorkbenchSkeleton } from './workbenchSkeleton';

export { BLOCK_PARAM, DISTRIBUTION_PARAM, VERSION_PARAM };

const NO_ENTRIES: readonly ICatalogEntry[] = [];
const NO_DISTRIBUTIONS: readonly IDistributionEntry[] = [];
const NO_DRAFTS: readonly IPaletteDrafts[] = [];

const blocksOfDistribution = (components: readonly ICatalogEntry[], d: IDistributionEntry): ICatalogEntry[] => components
  .filter((c) => c.reference.namespace === d.namespace && c.reference.version === d.version && !c.isRoot && !c.internal)
  .sort((a, b) => a.reference.name.localeCompare(b.reference.name));

const hasServerForPalette = (servers: IPaletteServers, namespace: string): boolean => takenPalettes(servers).some((t) => t.brand === namespace)
  || servers.offered.some((o) => o.brand === namespace);

function withServedOnly(listed: readonly IDistributionEntry[], servers: IPaletteServers): IDistributionEntry[] {
  const missing = takenPalettes(servers).filter((t) => !listed.some((d) => d.namespace === t.brand));
  return [...listed, ...missing.map((t) => ({ id: `served:${t.brand}`, namespace: t.brand, version: t.version, title: t.brand }))];
}

function resolveOpenedDistribution(options: {
  readonly opened: ReturnType<typeof useOpenedDistribution>[0];
  readonly distributions: readonly IDistributionEntry[];
  readonly components: readonly ICatalogEntry[];
  readonly versions: ReturnType<typeof catalogVersions>;
  readonly draftsOf: (namespace: string) => readonly IPaletteDrafts['drafts'][number][];
}): {
  readonly card: IDistributionEntry | undefined;
  readonly draft: IPaletteDrafts['drafts'][number] | null;
  readonly shown: IDistributionEntry | undefined;
  readonly block: ICatalogEntry | undefined;
} {
  const { opened, distributions, components, versions, draftsOf } = options;
  const card = opened.distribution ? distributions.find((d) => d.namespace === opened.distribution) : undefined;
  const draftId = opened.version?.startsWith(DRAFT_VERSION_PREFIX) ? opened.version.slice(DRAFT_VERSION_PREFIX.length) : null;
  const draft = card && draftId ? draftsOf(card.namespace).find((d) => d.id === draftId) ?? null : null;
  const shown = card && opened.version && !draftId ? versions.distribution(card.namespace, opened.version) ?? card : card;
  const block = shown && opened.block ? blocksOfDistribution(components, shown).find((c) => c.reference.name === opened.block) : undefined;
  return { card, draft, shown, block };
}

function Distributions(): ReactElement {
  const di = useDi(DI_CONTAINER_TOKEN);
  const catalog = useServerAction({ token: listComponentsToken, input: {} });
  const drafted = useServerAction({ token: paletteDraftsToken, input: {} });
  const reloadCatalog = useCallback(() => {
    if (di.hasByToken(SERVER_DATA_MANAGER)) di.getByToken(SERVER_DATA_MANAGER).invalidate(['catalog']);
  }, [di]);
  const palettes: readonly IPaletteDrafts[] = drafted.isSuccess() && drafted.serverData.ok ? drafted.serverData.palettes : NO_DRAFTS;
  const draftsOf = (namespace: string): readonly IPaletteDrafts['drafts'][number][] => palettes.find((p) => p.palette === namespace)?.drafts ?? [];
  const [opened, open] = useOpenedDistribution();
  const disabled = useDisabledDistributions();
  const servers = usePaletteServers(true);
  const { switches, set: setSwitch } = usePalettesSwitch();
  const ok = catalog.isSuccess() && catalog.serverData.ok;
  const components: readonly ICatalogEntry[] = ok ? catalog.serverData.components : NO_ENTRIES;
  const every: readonly IDistributionEntry[] = ok ? catalog.serverData.distributions ?? NO_DISTRIBUTIONS : NO_DISTRIBUTIONS;
  const versions = useMemo(() => catalogVersions(components, every), [components, every]);
  const latest = useMemo(() => latestIn(components.map((c) => c.id)), [components]);
  const isOff = (d: IDistributionEntry): boolean => disabled.includes(d.namespace);
  const distributions = withServedOnly(every
    .filter((d) => !d.internal && compareVersions(d.version, versions.latest(d.namespace) ?? d.version) === 0 && (blocksOfDistribution(components, d).length > 0 || hasServerForPalette(servers, d.namespace))), servers)
    .sort((a, b) => Number(isOff(a)) - Number(isOff(b)));
  const libraryRootOf = (d: IDistributionEntry): string | undefined => components.find((c) => c.isRoot
    && c.reference.namespace === d.namespace && c.reference.version === d.version)?.id;

  if (catalog.isLoading()) return <WorkbenchSkeleton variant="cards"
                                                     label="Loading tile palettes" />;
  if (catalog.isError() || !ok) return <div className="distributions distributions--note">Could not read the tile palettes</div>;
  const { card, draft, shown, block } = resolveOpenedDistribution({ opened, distributions, components, versions, draftsOf });
  const atVersion = (version: string): string | null => (card && compareVersions(version, card.version) !== 0 ? version : null);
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
    return (
      <DistributionDetailView shown={shown}
                              blocks={blocksOfDistribution(components, shown)}
                              deployed={versions.versions(shown.namespace)}
                              drafts={draftsOf(shown.namespace)}
                              draft={draft}
                              off={isOff(shown)}
                              switches={switches}
                              servers={servers}
                              libraryRoot={libraryRootOf(shown)}
                              latest={latest}
                              onSetSwitch={setSwitch}
                              onBack={() => open({ distribution: null, block: null })}
                              onSelectVersion={(value) => open({
                                distribution: shown.namespace,
                                version: value.startsWith(DRAFT_VERSION_PREFIX) ? value : atVersion(value),
                                block: null,
                              })}
                              onOpenBlock={(blockName) => open({ distribution: shown.namespace, version: atVersion(shown.version), block: blockName })} />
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
                            blocks={blocksOfDistribution(components, d).length}
                            drafts={draftsOf(d.namespace).length}
                            off={isOff(d)}
                            servedBy={servedFrom(servers, d.namespace)}
                            onOpen={() => open({ distribution: d.namespace, block: null })} />
        ))}
      </div>
      <PalettesNotAdded servers={servers} />
      <ExternalTileHostsSection />
    </div>
  );
}

export function DistributionsView(): ReactElement {
  return (
    <TooltipHost>
      <Distributions />
    </TooltipHost>
  );
}
