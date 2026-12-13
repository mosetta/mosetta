/** @ui-surface workbench.shell — Workbench navigation shell, tabs, sidebar, and routed studio views */
// The SHELL of the workbench (routed by pages): a sidebar — the project,
// Home / Pages / Prefabs, the documents recently opened, the account — and the content beside it.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactElement, ReactNode } from 'react';
import {
  defineComponentSide,
  useAddToHead,
  useChildren,
  useDi,
  useDiOptional,
  useIsPreviewMode,
  useRoute,
} from '@mosetta/react';
import { markInternalTile, ProvideDiScope, useChildEntries, useDiScope } from '@mosetta/react/internal';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import { useServerActionCall } from '@mosetta/react/server-action';
import { SERVER_DATA_MANAGER } from '@mosetta/server-action/client';
import { BlockScope, DI_CONTAINER_TOKEN } from '@mosetta/di';
import { Mosaic, PlatformTheme, usePlatformTheme } from '@mosetta/ui';
import '@mosetta/ui/platform-theme.css';
import { TooltipHost } from '../content/tooltips';
import '../content/workbenchScale.css';
import './workbench.css';
import './workbenchTheme.css';
import { WorkbenchAddress } from './workbenchAddress';
import type { TWorkbenchView } from './workbenchAddress';
import { RecentDocumentsStore } from './recent';
import type { IRecentEntry } from './recent';
import { useProjectInfo } from './projectInfo';
import type { IProjectInfo } from './projectInfo';
import { CanvasTools, EDITOR_TOOLS_TOKEN } from '../canvas/canvasTools';
import { AssistantPanel } from './assistant';
import type { IAssistantHost } from './assistant';
import { AssistantFeedModel } from './assistantFeedModel';
import { RolePalettesContext, roleRouteOf, useRolePalettesState } from './paletteRoles';
import { ONBOARDING_PARAM, WorkbenchOnboarding } from './onboarding';
import { takeTaskToken } from '../memory/memoryCommon';
import { useSelectedScope } from './selectedScope';
import { Sidebar } from './workbenchNav';
import { useSidebarLayout, useWorkbenchNavigation, WorkbenchNavOverlays } from './workbenchNavigation';
import type { IWorkbenchNavigation } from './workbenchNavigation';
import { ApiIcon, DistributionsIcon, HomeIcon, PagesIcon, PrefabsIcon, TelemetryIcon } from './workbenchIcons';
import { StudioFallback, StudioNav } from './workbenchStudioNav';
import { TelemetryWorkbenchContent } from '../telemetryWorkspace/telemetryWorkbenchContent';

function useRecent(): readonly IRecentEntry[] {
  const [held, setHeld] = useState<readonly IRecentEntry[]>(() => RecentDocumentsStore.read(window));
  useEffect(() => RecentDocumentsStore.subscribe(window, () => setHeld(RecentDocumentsStore.read(window))), []);
  return held;
}

const subscribeToHistory = (listen: () => void): (() => void) => {
  window.addEventListener('popstate', listen);
  return () => window.removeEventListener('popstate', listen);
};
const readSearch = (): string => window.location.search;
const noSearch = (): string => '';

function useToolsScope(): BlockScope {
  const di = useDi(DI_CONTAINER_TOKEN);
  const parentScope = useDiScope();
  const tools = CanvasTools.nodesOf(useChildEntries().map((entry) => entry.node));
  const held = useRef(tools);
  held.current = tools;
  const [scope] = useState(() => {
    const shellScope = new BlockScope(parentScope);
    di.registerScope(shellScope);
    di.registerValueOfToken(EDITOR_TOOLS_TOKEN, { list: () => held.current }, shellScope);
    return shellScope;
  });
  useEffect(() => () => di.disposeScope(scope), [di, scope]);
  return scope;
}

function useAssistantOnboarding({ project, assistantHost, goTo }: {
  project: IProjectInfo;
  assistantHost: IAssistantHost | null;
  goTo: (target: TWorkbenchView) => void;
}) {
  const [starter, setStarter] = useState<string | null>(null);
  const [onboarding, setOnboarding] = useState(WorkbenchOnboarding.read);
  const takeTask = useServerActionCall(takeTaskToken);

  // Clean up any legacy compact floating drawer preference from earlier versions.
  useEffect(() => {
    AssistantFeedModel.clearLegacyDrawerFlag(window.localStorage);
  }, []);

  const dismissOnboarding = useCallback((): void => {
    WorkbenchOnboarding.write(null);
    setOnboarding(null);
  }, []);

  useEffect(() => {
    if (!project.described || !project.signedIn || !assistantHost || !new URLSearchParams(window.location.search).has(ONBOARDING_PARAM)) return;
    window.history.replaceState(window.history.state, '', WorkbenchOnboarding.withoutParam(window.location.href));
    void WorkbenchOnboarding.take(() => takeTask({})).then((taken) => {
      if (!taken) return;
      const line = { from: taken.from };
      WorkbenchOnboarding.write(line);
      setOnboarding(line);
      setStarter(taken.task);
      goTo({ view: 'studio' });
    });
  }, [project.described, project.signedIn, assistantHost, takeTask, goTo]);

  return { starter, onboarding, dismissOnboarding };
}

function ShellMain({ studio, base, project, palettesState, selectedScope, assistantHost, assistant, domainHref, nav, children }: {
  studio: boolean;
  base: string;
  project: IProjectInfo;
  palettesState: ReturnType<typeof useRolePalettesState>;
  selectedScope: string;
  assistantHost: IAssistantHost | null;
  assistant: ReturnType<typeof useAssistantOnboarding>;
  domainHref: string | null;
  nav: IWorkbenchNavigation;
  children: ReactNode;
}): ReactElement {
  const onboardingLine = assistant.onboarding ? { ...assistant.onboarding, domainHref, onDismiss: assistant.dismissOnboarding } : null;
  return (
    <main className="workbench__main"
          data-test-id="workbench-main"
          aria-busy={nav.pending || undefined}>
      <WorkbenchNavOverlays nav={nav} />
      {studio ? null : children}
      {studio && assistantHost ? (
        <AssistantPanel host={assistantHost}
                        starter={assistant.starter}
                        nav={<StudioNav base={base}
                                        project={project} />}
                        onboarding={onboardingLine} />
      ) : null}
      {studio && !assistantHost ? (
        <StudioFallback base={base}
                        project={project}
                        palettesState={palettesState}
                        selectedScope={selectedScope} />
      ) : null}
    </main>
  );
}

function Shell(): ReactElement {
  const di = useDi(DI_CONTAINER_TOKEN);
  const route = useRoute();
  const project = useProjectInfo();
  const children = useChildren({ max: 'many' });
  const toolsScope = useToolsScope();
  const pathname = route?.path ?? window.location.pathname;
  const base = WorkbenchAddress.basePathOf(route?.pattern ?? null, pathname);
  const search = useSyncExternalStore(subscribeToHistory, readSearch, noSearch);
  const searchParams = new URLSearchParams(route?.search ?? search);
  const view = WorkbenchAddress.parseWorkbenchPath(pathname, base, searchParams);
  const router = useDiOptional(ROUTER_TOKEN) ?? null;
  const palettesState = useRolePalettesState(project);
  const isBusy = useCallback(
    (): boolean => (di.hasByToken(SERVER_DATA_MANAGER) ? di.getByToken(SERVER_DATA_MANAGER).hasInflight() : false),
    [di],
  );
  const nav = useWorkbenchNavigation({
    route,
    view,
    router,
    prefetchReady: project.described && !palettesState.loading,
    isBusy,
  });
  const goTo = useCallback((target: TWorkbenchView): void => {
    void nav.navigate(WorkbenchAddress.pathOfView(base, target).pathname, target);
  }, [base, nav]);
  const sidebar = useSidebarLayout(view.view === 'editor');
  const recent = useRecent();
  const assistantPath = roleRouteOf(palettesState.palettes, 'assistant');
  const transcribeAction = roleRouteOf(palettesState.palettes, 'transcribe');
  const assistantHost = useMemo(() => (assistantPath ? { assistant: assistantPath, conversations: true, transcribeAction } : null),
    [assistantPath, transcribeAction]);
  const hasAssistant = Boolean(assistantPath);
  const assistant = useAssistantOnboarding({ project, assistantHost, goTo });
  const selectedScope = useSelectedScope();
  const studio = view.view === 'studio';
  const dataKind = view.view === 'list' || view.view === 'editor' ? view.kind : undefined;
  const { theme } = usePlatformTheme('dark');
  return (
    <TooltipHost>
      <div className="workbench"
           data-test-id="workbench"
           data-theme={theme}
           data-view={view.view}
           data-kind={dataKind}
           data-pending={nav.pending ? 'true' : undefined}>
        {studio ? null : (
          <Sidebar view={view}
                   base={base}
                   compact={sidebar.compact}
                   pinned={sidebar.pinned}
                   recent={recent}
                   project={project}
                   assistant={hasAssistant}
                   nav={nav}
                   onCompact={sidebar.setCompact}
                   onPinned={sidebar.onPinned} />
        )}
        <ProvideDiScope scope={toolsScope}>
          <RolePalettesContext.Provide value={palettesState.palettes}>
            <ShellMain studio={studio}
                       base={base}
                       project={project}
                       palettesState={palettesState}
                       selectedScope={selectedScope}
                       assistantHost={assistantHost}
                       assistant={assistant}
                       domainHref={project.domainsOrigin ? WorkbenchAddress.pathOfView(base, { view: 'domains' }).pathname : null}
                       nav={nav}>
              <TelemetryWorkbenchContent view={view}
                                         project={project}
                                         location={{ base, scopeId: selectedScope }}
                                         search={searchParams}>{children}</TelemetryWorkbenchContent>
            </ShellMain>
          </RolePalettesContext.Provide>
        </ProvideDiScope>
      </div>
    </TooltipHost>
  );
}

const PREVIEW_NAV_ITEMS = [
  { id: 'home', label: 'Home', icon: HomeIcon, active: true },
  { id: 'pages', label: 'Pages', icon: PagesIcon, active: false },
  { id: 'prefabs', label: 'Prefabs', icon: PrefabsIcon, active: false },
  { id: 'api', label: 'API', icon: ApiIcon, active: false },
  { id: 'distributions', label: 'Tile palettes', icon: DistributionsIcon, active: false },
  { id: 'telemetry', label: 'Telemetry', icon: TelemetryIcon, active: false },
] as const;

function PreviewShell(): ReactElement {
  const childEntries = useChildEntries();
  const children = useChildren({ max: 'many' });
  return (
    <div className="workbench workbench--preview"
         data-test-id="workbench"
         data-workbench-preview-stub>
      <aside className="workbench__sidebar"
             data-test-id="workbench-sidebar">
        <div className="workbench__sidebar-head">
          <div className="workbench__project">
            <Mosaic seed="preview"
                    size={24} />
            <span className="workbench__project-name">preview.mosetta.dev</span>
          </div>
        </div>
        <div className="workbench__nav">
          {PREVIEW_NAV_ITEMS.map((item) => (
            <div key={item.id}
                 className={`workbench__nav-item${item.active ? ' workbench__nav-item--active' : ''}`}>
              <span className="workbench__nav-icon">{item.icon}</span>
              <span className="workbench__nav-label">{item.label}</span>
            </div>
          ))}
        </div>
      </aside>
      <main className="workbench__main"
            data-test-id="workbench-main">
        {childEntries.length > 0 ? children : (
          <div className="workbench__preview-summary">
            <h2 className="workbench__preview-title">Workbench</h2>
            <p className="workbench__preview-meta">preview.mosetta.dev&nbsp;· 3 published pages&nbsp;· 2 prefabs</p>
          </div>
        )}
      </main>
    </div>
  );
}

function WorkbenchBlock(): ReactElement | null {
  useAddToHead()('nc-theme-boot', 'script', {}, PlatformTheme.bootstrapScript());
  if (useIsPreviewMode()) return <PreviewShell />;
  if (typeof window === 'undefined') return null; // nothing to show a server: the shell is the browser's
  return <Shell />;
}

export default markInternalTile(defineComponentSide({
  Component: WorkbenchBlock,
  defaultSettings() {
    return {};
  },
}));
