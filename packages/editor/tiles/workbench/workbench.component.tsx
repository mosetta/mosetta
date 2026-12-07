/** @ui-surface workbench.shell — Workbench navigation shell, tabs, sidebar, and routed studio views */
// The SHELL of the workbench (routed by pages): a sidebar — the project,
// Home / Pages / Prefabs, the documents recently opened, the account — and the content beside it.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import {
  defineComponentSide,
  markInternalTile,
  ProvideDiScope,
  useAddToHead,
  useChildEntries,
  useChildren,
  useDi,
  useDiOptional,
  useDiScope,
  useIsPreviewMode,
  useRoute,
} from '@mosetta/react';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import { useServerActionCall } from '@mosetta/react/server-action';
import { BlockScope, DI_CONTAINER_TOKEN } from '@mosetta/di';
import { PlatformTheme, usePlatformTheme } from '@mosetta/ui';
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
import { RolePalettesContext, roleRouteOf, useRolePalettesState } from './paletteRoles';
import { ONBOARDING_PARAM, WorkbenchOnboarding } from './onboarding';
import { takeTaskToken } from '../memory/memoryCommon';
import { useSelectedScope } from './selectedScope';
import { ASSISTANT_OPEN_KEY, SIDEBAR_PINNED_KEY, WorkbenchFlags } from './workbenchIcons';
import { Sidebar } from './workbenchNav';
import { StudioFallback, StudioNav } from './workbenchStudioNav';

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

function useSidebarLayout(editor: boolean) {
  const [pinned, setPinned] = useState(() => WorkbenchFlags.read(SIDEBAR_PINNED_KEY, false));
  const [compact, setCompact] = useState(() => !pinned && (editor || window.innerWidth <= 640));
  const [wasEditor, setWasEditor] = useState(editor);
  if (wasEditor !== editor) {
    setWasEditor(editor);
    if (!pinned) setCompact(editor || window.innerWidth <= 640);
  }
  useEffect(() => {
    if (pinned || editor) return undefined;
    const narrow = window.matchMedia?.('(max-width: 640px)');
    const update = (event: MediaQueryListEvent): void => setCompact(event.matches);
    narrow?.addEventListener('change', update);
    return () => narrow?.removeEventListener('change', update);
  }, [pinned, editor]);
  const onPinned = useCallback((next: boolean): void => {
    setPinned(next);
    WorkbenchFlags.write(SIDEBAR_PINNED_KEY, next);
    if (next) setCompact(false);
  }, []);
  return { pinned, compact, setCompact, onPinned };
}

function useAssistantShell({ project, assistantHost, goTo }: {
  project: IProjectInfo;
  assistantHost: IAssistantHost | null;
  goTo: (target: TWorkbenchView) => void;
}) {
  const [assistantOpen, setAssistantOpen] = useState(() => WorkbenchFlags.read(ASSISTANT_OPEN_KEY, true));
  const [assistantWorking, setAssistantWorking] = useState(false);
  const [starter, setStarter] = useState<string | null>(null);
  const [onboarding, setOnboarding] = useState(WorkbenchOnboarding.read);
  const takeTask = useServerActionCall(takeTaskToken);
  const hasAssistant = Boolean(assistantHost);

  const toggleAssistant = useCallback((): void => {
    setAssistantOpen((open) => {
      WorkbenchFlags.write(ASSISTANT_OPEN_KEY, !open);
      return !open;
    });
  }, []);
  const closeAssistant = useCallback((): void => {
    setAssistantOpen(false);
    WorkbenchFlags.write(ASSISTANT_OPEN_KEY, false);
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
      setAssistantOpen(true);
      WorkbenchFlags.write(ASSISTANT_OPEN_KEY, true);
      setStarter(taken.task);
      goTo({ view: 'studio' });
    });
  }, [project.described, project.signedIn, assistantHost, takeTask, goTo]);

  useEffect(() => {
    if (!hasAssistant) return undefined;
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        toggleAssistant();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hasAssistant, toggleAssistant]);

  return { assistantOpen, assistantWorking, setAssistantWorking, closeAssistant, starter, onboarding, dismissOnboarding };
}

function ShellMain({ studio, placement, base, project, palettesState, selectedScope, assistantHost, assistant, domainHref, expandAssistant, children }: {
  studio: boolean;
  placement: 'bottom' | 'tree' | 'studio';
  base: string;
  project: IProjectInfo;
  palettesState: ReturnType<typeof useRolePalettesState>;
  selectedScope: string;
  assistantHost: IAssistantHost | null;
  assistant: ReturnType<typeof useAssistantShell>;
  domainHref: string | null;
  expandAssistant: () => void;
  children: ReturnType<typeof useChildren>;
}): ReactElement {
  const showPanel = Boolean(assistantHost && (assistant.assistantOpen || studio || assistant.assistantWorking));
  const onboardingLine = assistant.onboarding ? { ...assistant.onboarding, domainHref, onDismiss: assistant.dismissOnboarding } : null;
  return (
    <main className="workbench__main"
          data-test-id="workbench-main">
      {studio ? null : children}
      {assistant.assistantWorking && !studio ? (
        <div className="workbench__frozen"
             data-test-id="workbench-frozen">
          <span className="workbench__frozen-note">The assistant is working…</span>
        </div>
      ) : null}
      {showPanel && assistantHost ? (
        <AssistantPanel placement={placement}
                        host={assistantHost}
                        onClose={assistant.closeAssistant}
                        onWorking={assistant.setAssistantWorking}
                        starter={assistant.starter}
                        onExpand={expandAssistant}
                        nav={studio ? <StudioNav base={base}
                                                 project={project} /> : null}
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

function domainHrefOf(project: IProjectInfo): string | null {
  const site = project.host.split('.')[0];
  return project.platformOrigin && site ? `${project.platformOrigin}/sites/${encodeURIComponent(site)}/domain` : null;
}

function Shell(): ReactElement {
  const route = useRoute();
  const project = useProjectInfo();
  const children = useChildren({ max: 'many' });
  const toolsScope = useToolsScope();
  const pathname = route?.path ?? window.location.pathname;
  const base = WorkbenchAddress.basePathOf(route?.pattern ?? null, pathname);
  const search = useSyncExternalStore(subscribeToHistory, readSearch, noSearch);
  const view = WorkbenchAddress.parseWorkbenchPath(pathname, base, new URLSearchParams(route?.search ?? search));
  const editor = view.view === 'editor';
  const studio = view.view === 'studio';
  const router = useDiOptional(ROUTER_TOKEN);
  const goTo = useCallback((target: TWorkbenchView): void => {
    const path = WorkbenchAddress.pathOfView(base, target).pathname;
    if (router?.active) void router.navigate(path);
    else window.location.assign(path);
  }, [base, router]);
  const sidebar = useSidebarLayout(editor);
  const recent = useRecent();
  const expandAssistant = useCallback((): void => goTo({ view: 'studio' }), [goTo]);
  const palettesState = useRolePalettesState(project);
  const assistantPath = roleRouteOf(palettesState.palettes, 'assistant');
  const transcribeAction = roleRouteOf(palettesState.palettes, 'transcribe');
  const assistantHost = useMemo(() => (assistantPath ? { assistant: assistantPath, conversations: true, transcribeAction } : null),
    [assistantPath, transcribeAction]);
  const hasAssistant = Boolean(assistantPath);
  const assistant = useAssistantShell({ project, assistantHost, goTo });
  const selectedScope = useSelectedScope();
  const placement = studio ? 'studio' : editor ? 'tree' : 'bottom';
  const { theme } = usePlatformTheme('dark');
  const dataAssistant = hasAssistant && (assistant.assistantOpen || studio) ? placement : undefined;
  const dataKind = view.view === 'list' || view.view === 'editor' ? view.kind : undefined;
  return (
    <TooltipHost>
      <div className="workbench"
           data-test-id="workbench"
           data-theme={theme}
           data-view={view.view}
           data-kind={dataKind}
           data-assistant={dataAssistant}>
        {studio ? null : (
          <Sidebar view={view}
                   base={base}
                   compact={sidebar.compact}
                   pinned={sidebar.pinned}
                   recent={recent}
                   project={project}
                   assistant={hasAssistant}
                   onCompact={sidebar.setCompact}
                   onPinned={sidebar.onPinned} />
        )}
        <ProvideDiScope scope={toolsScope}>
          <RolePalettesContext.Provide value={palettesState.palettes}>
            <ShellMain studio={studio}
                       placement={placement}
                       base={base}
                       project={project}
                       palettesState={palettesState}
                       selectedScope={selectedScope}
                       assistantHost={assistantHost}
                       assistant={assistant}
                       domainHref={domainHrefOf(project)}
                       expandAssistant={expandAssistant}>{children}</ShellMain>
          </RolePalettesContext.Provide>
        </ProvideDiScope>
      </div>
    </TooltipHost>
  );
}

function PreviewShell(): ReactElement {
  const children = useChildren({ max: 'many' });
  return (
    <div className="workbench workbench--preview"
         data-workbench-preview-stub>
      <main className="workbench__main"
            data-test-id="workbench-main">
        {children}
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
