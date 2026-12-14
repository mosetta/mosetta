/**
 * @ui-surface workbench.home — Workbench project home, notes, icon, and repository status
 * @ui-case workbench.home.notes-and-icon [browser] — Owner updates Project Notes and uploads Site Icon on Workbench Home
 */
// HOME of the workbench: the project — its name and addresses, the site itself as
// it is published, and beside it what is worth knowing at a glance. One page under
// `/workbench/{...rest}`: whatever the sidebar's links name that no other page answers lands here.
import { lazy, Suspense, useMemo } from 'react';
import type { ReactElement } from 'react';
import { defineComponentSide, ExtensionSlot, Link, useIsPreviewMode, useRoute } from '@mosetta/react';
import { markInternalTile } from '@mosetta/react/internal';
import { useServerAction } from '@mosetta/react/server-action';
import { listPagesToken } from '../content/contentCommon';
import type { IPageListEntry } from '../content/contentCommon';
import { readHomeMemoryToken } from '../memory/memoryCommon';
import '../content/workbenchScale.css';
import './workbenchHome.css';
import { WorkbenchSkeleton } from '../content/workbenchSkeleton';
import { WORKBENCH_HOME_BANNERS_SLOT } from '../workbench/entityBadges';
import { WorkbenchAddress } from '../workbench/workbenchAddress';
import { IProjectInfo, useProjectInfo } from '../workbench/projectInfo';
import { RolePalettesContext, roleRouteOf, useRolePalettes } from '../workbench/paletteRoles';
import type { IRolePalette } from '../workbench/paletteRoles';
import { HomePreviewCard } from './homePreviewCard';
import { useMembers } from './membersState';
import { ResourcesCard } from './resources';
import { NotesCard } from './notes';
import { ProjectIcon } from './projectIcon';
import { JournalCard } from './journal';

const CatchallList = lazy(async () => ({ default: (await import('../pagesPanel/pagesPanel.component')).PagesPanelRoute }));
const CatchallEditor = lazy(async () => ({ default: (await import('../workbenchEditor/workbenchEditor.component')).WorkbenchEditorRoute }));

// Projects bootstrapped with only the catch-all page share the dedicated list and editor views.
function catchallContent(pathname: string, base: string, search: URLSearchParams): ReactElement | null {
  const view = WorkbenchAddress.parseWorkbenchPath(pathname, base, search);
  if (view.view === 'home' || view.view === 'studio' || view.view === 'telemetry') return null;
  const [section, item] = pathname.slice(base.length).split('/').filter(Boolean);
  if (!section) return null;
  return (
    <Suspense fallback={<WorkbenchSkeleton variant="cards"
                                           label="Loading Workbench" />}>
      {item ? <CatchallEditor /> : <CatchallList asked={section} />}
    </Suspense>
  );
}

const OutIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M6.5 3.5H3.5v9h9V9.5M9 3.5h3.5V7M12.5 3.5L7.5 8.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round" />
  </svg>
);

const projectNameOf = (host: string): string => host.split(':')[0].split('.')[0] || host;
const bareAddressOf = (address: string): string => address.replace(/^https?:\/\//, '');

function HomeRoutesCard({ live, base }: { live: readonly IPageListEntry[]; base: string }): ReactElement {
  return (
    <div className="workbench__home-fact workbench__home-routes">
      <div className="workbench__home-routes-head">
        <span className="workbench__home-fact-label">Live routes</span>
        <Link className="workbench__home-routes-all"
              href={`${base}/pages`}>
          {`See all ${live.length} ${live.length === 1 ? 'page' : 'pages'}`}
        </Link>
      </div>
      {live.length ? (
        <ul className="workbench__home-route-list">
          {live.map((page) => (
            <li key={page.name}>
              <Link className="workbench__home-route"
                    data-test-id="workbench-home-route"
                    data-page={page.name}
                    data-tooltip={`Open ${page.livePattern ?? page.name} in the editor`}
                    href={`${base}/pages/${encodeURIComponent(page.name)}`}>
                <span className="workbench__home-route-path">{page.livePattern ?? page.name}</span>
                <span className="workbench__home-route-rev">r{page.meta.live}</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="workbench__home-routes-empty">No published pages yet.</p>
      )}
    </div>
  );
}

function PeopleStatTile({ base }: { readonly base: string }): ReactElement {
  const { data } = useMembers();
  const count = data ? data.people.length : null;
  const rolesText = data ? `${data.roles.length}\u00A0${data.roles.length === 1 ? 'role' : 'roles'}` : 'roles';
  return (
    <Link className="workbench__home-fact workbench__home-fact--button"
          data-test-id="workbench-home-people"
          href={`${base}/people`}>
      <span className="workbench__home-fact-value">{count ?? '…'}</span>
      <span className="workbench__home-fact-label">{`People & ${rolesText}`}</span>
    </Link>
  );
}

function HomeStatsRow({ base, listed, liveCount, drafts, prefabCount, showPeople }: {
  base: string;
  listed: boolean;
  liveCount: number;
  drafts: number;
  prefabCount: number | null;
  showPeople: boolean;
}): ReactElement {
  const draftSummary = listed && drafts ? `\u00A0· ${drafts}\u00A0${drafts === 1 ? 'draft' : 'drafts'}` : '';
  return (
    <div className={`workbench__home-fact-row${showPeople ? ' workbench__home-fact-row--three' : ''}`}>
      <Link className="workbench__home-fact workbench__home-fact--button"
            href={`${base}/pages`}>
        <span className="workbench__home-fact-value">{listed ? liveCount : '…'}</span>
        <span className="workbench__home-fact-label">Published {liveCount === 1 ? 'page' : 'pages'}{draftSummary}</span>
      </Link>
      <Link className="workbench__home-fact workbench__home-fact--button"
            href={`${base}/prefabs`}>
        <span className="workbench__home-fact-value">{prefabCount ?? '…'}</span>
        <span className="workbench__home-fact-label">{prefabCount === 1 ? 'Prefab' : 'Prefabs'}</span>
      </Link>
      {showPeople ? <PeopleStatTile base={base} /> : null}
    </div>
  );
}

function HomeFactsAside({ project, base, hasAssistant, listed, prefabCount }: {
  project: IProjectInfo;
  base: string;
  hasAssistant: boolean;
  listed: readonly IPageListEntry[] | null;
  prefabCount: number | null;
}): ReactElement {
  const live = listed?.filter((page) => page.meta.live != null && !page.meta.locked) ?? [];
  const drafts = listed?.reduce((sum, page) => sum + page.drafts.length, 0) ?? 0;
  return (
    <aside className="workbench__home-facts"
           data-test-id="workbench-home-facts">
      {hasAssistant && project.signedIn ? (
        <Link className="workbench__home-studio"
              data-test-id="workbench-home-studio"
              href={`${base}/assistant`}>
          <span className="workbench__home-studio-mark"
                aria-hidden="true">✦</span>
          <span className="workbench__home-studio-words">
            <span className="workbench__home-studio-title">Start with the assistant</span>
            <span className="workbench__home-studio-line">Say what the site needs — it builds it while you watch, beside the chat</span>
          </span>
          <span className="workbench__home-studio-go">Start</span>
        </Link>
      ) : null}
      <HomeStatsRow base={base}
                    listed={Boolean(listed)}
                    liveCount={live.length}
                    drafts={drafts}
                    prefabCount={prefabCount}
                    showPeople={Boolean(project.signedIn && project.capabilities.members)} />
      <HomeRoutesCard live={live}
                      base={base} />
    </aside>
  );
}

const HOME_JOURNAL_LIMIT = 8;

function HomeMemorySection({ signedIn, repositories }: {
  readonly signedIn: boolean;
  readonly repositories: string | null;
}): ReactElement | null {
  const memory = useServerAction({ token: readHomeMemoryToken, input: { journalLimit: HOME_JOURNAL_LIMIT } });
  if (!signedIn) return null;
  const loaded = memory.isSuccess();
  const data = loaded ? memory.serverData : null;
  return (
    <>
      <div className="workbench__home-secondary"
           data-test-id="workbench-home-row2">
        <NotesCard initialLoaded={loaded}
                   initialNotes={data?.notes ?? null} />
        <ResourcesCard repositories={repositories}
                       initialLoaded={loaded}
                       initialResources={data?.resources ?? []} />
      </div>
      <JournalCard initialLoaded={loaded}
                   initialEntries={data?.entries ?? []} />
    </>
  );
}

/** Home: the project header, balanced 2-row Bento grid (preview + live facts, then About + Linked). */
function HomeView({ project, base, palettes }: { project: IProjectInfo; base: string; palettes: readonly IRolePalette[] }): ReactElement {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const addresses = [origin, ...(project.publicOrigin && project.publicOrigin !== origin ? [project.publicOrigin] : [])];
  const listing = useServerAction({ token: listPagesToken, input: { kinds: ['pages', 'prefabs'] } });
  const listed = listing.isSuccess() && listing.serverData.ok ? listing.serverData.pages : null;
  const prefabCount = listing.isSuccess() && listing.serverData.ok ? (listing.serverData.prefabs?.length ?? 0) : null;
  const bannerContext = useMemo(() => ({ host: project.host, base, signedIn: Boolean(project.signedIn) }), [project.host, base, project.signedIn]);
  return (
    <div className="workbench__home"
         data-test-id="workbench-home">
      <header className="workbench__home-head">
        <ProjectIcon name={projectNameOf(project.host)}
                     icon={project.icon}
                     editable={Boolean(project.signedIn)}
                     draw={project.signedIn ? roleRouteOf(palettes, 'icon') : null} />
        <div className="workbench__home-title-wrap">
          <h1 className="workbench__home-name">{projectNameOf(project.host)}</h1>
          <div className="workbench__home-addresses">
            {addresses.map((address) => (
              <a key={address}
                 className="workbench__home-address"
                 href={address}
                 target="_blank"
                 rel="noreferrer">
                {bareAddressOf(address)}
                {OutIcon}
              </a>
            ))}
          </div>
        </div>
      </header>
      <ExtensionSlot name={WORKBENCH_HOME_BANNERS_SLOT}
                     context={bannerContext} />
      <div className="workbench__home-body"
           data-test-id="workbench-home-row1">
        <HomePreviewCard origin={origin}
                         publicOrigin={project.publicOrigin}
                         host={project.host} />
        <HomeFactsAside project={project}
                        base={base}
                        hasAssistant={Boolean(roleRouteOf(palettes, 'assistant'))}
                        listed={listed}
                        prefabCount={prefabCount} />
      </div>
      {project.signedIn || !project.described ? (
        <HomeMemorySection signedIn={Boolean(project.signedIn)}
                           repositories={project.capabilities.repositories ?? null} />
      ) : null}
    </div>
  );
}

function StandaloneHome({ project, base }: { project: IProjectInfo; base: string }): ReactElement {
  const palettes = useRolePalettes(project);
  return <HomeView project={project}
                   base={base}
                   palettes={palettes} />;
}

function HomeBlock(): ReactElement | null {
  const route = useRoute();
  const project = useProjectInfo();
  const palettes = RolePalettesContext.useOptional();
  const preview = useIsPreviewMode();
  if (preview) {
    return <div className="workbench__home workbench__home--bare"
                data-workbench-preview-stub>Home inside a preview does not load the site</div>;
  }
  if (typeof window === 'undefined') return null; // the facts and the frame are the browser's
  const pathname = route?.path ?? window.location.pathname;
  const base = WorkbenchAddress.basePathOf(route?.pattern ?? null, pathname);
  const fallback = catchallContent(pathname, base, new URLSearchParams(route?.search ?? window.location.search));
  if (fallback) return fallback;
  if (palettes === null) return <StandaloneHome project={project}
                                                base={base} />;
  return <HomeView project={project}
                   base={base}
                   palettes={palettes} />;
}

export default markInternalTile(defineComponentSide({
  Component: HomeBlock,
  definesSlots: [WORKBENCH_HOME_BANNERS_SLOT],
  defaultSettings() {
    return {};
  },
}));
