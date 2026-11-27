// The SHELL of the workbench (ADR-0050, by pages since ADR-0051 §4): a sidebar — the project,
// Home / Pages / Prefabs, the documents recently opened, the account — and the content beside
// it: whatever page of the workbench the address names (Home, a list, the editor), as the page's
// own blocks under the shell's outlet. The shell is one block on three pages, under one node id,
// so a move between them keeps it mounted; its links move in place through the client router.
//
// TOOLS (ADR-0062): the blocks in the shell's `tools` slot are not drawn here — the shell hands
// them to the canvases below it (canvasTools.ts), each of which offers them on its bar.
import { defineComponentSide, Link, markInternalTile } from '@mosetta/react';
import { ProvideDiScope, useChildEntries, useChildren, useDi, useDiOptional, useDiScope, useIsPreviewMode, useRoute } from '@mosetta/react';
import { ROUTER_TOKEN } from '@mosetta/runtime/client';
import { useServerActionCall } from '@mosetta/react/server-action';
import { BlockScope, DI_CONTAINER_TOKEN } from '@mosetta/di';
import { Mosaic } from '@mosetta/ui';
import type { ContentKind } from '@mosetta/content';
import { ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { TooltipHost } from '../content/tooltips';
import '../content/workbenchScale.css';
import './workbench.css';
import { basePathOf, parseWorkbenchPath, pathOfView, TWorkbenchView } from './workbenchAddress';
import { IRecentEntry, readRecent, subscribeRecent } from './recent';
import { IProjectInfo, useProjectInfo } from './projectInfo';
import { EDITOR_TOOLS_TOKEN, toolNodesOf } from '../canvas/canvasTools';
import { AssistantPanel } from './assistant';
import { roleRouteOf, useRolePalettesState } from './paletteRoles';
import { ONBOARDING_PARAM, readOnboarding, takeOnboarding, withoutOnboardingParam, writeOnboarding } from './onboarding';
import { takeTaskToken } from '../memory/memoryCommon';
import { ScopePicker } from '../content/scopesView';
import { scopeHref, useSelectedScope } from './selectedScope';

const BackIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M9.5 3.5L5 8l4.5 4.5M5.5 8H13"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

// the site's addresses — a plug: what other programs connect to
const ApiIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M5.5 2.5v3M10.5 2.5v3M3.5 5.5h9v2.2a4.5 4.5 0 0 1-9 0V5.5zM8 12.2v1.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

const TelemetryIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M1.8 9.2h2.4l1.6-4.4 2.4 6.6 1.8-4.2h1.6l1.1 2h1.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

// a painter's palette — the prefabs keep the cube
const DistributionsIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M8 2.5c-3.1 0-5.5 2.3-5.5 5.3S4.9 13 7.9 13c.8 0 1.3-.5 1.3-1.2 0-.4-.2-.7-.4-1-.2-.3-.4-.6-.4-1 0-.7.6-1.2 1.3-1.2h1.4c1.4 0 2.4-1 2.4-2.4 0-2.1-2.4-3.7-5.5-3.7z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinejoin="round" />
    <circle cx="5.2"
            cy="7.7"
            r="0.95"
            fill="currentColor" />
    <circle cx="6.8"
            cy="5.1"
            r="0.95"
            fill="currentColor" />
    <circle cx="9.9"
            cy="5.2"
            r="0.95"
            fill="currentColor" />
  </svg>
);

const HomeIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M2.5 7.5L8 2.8l5.5 4.7M4 6.8V13h3V9.5h2V13h3V6.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round" />
  </svg>
);

const PagesIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M4 2.5h5.5L12.5 5.5V13.5H4z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round" />
    <path d="M9.5 2.5v3h3M6 8.5h4M6 10.8h4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3" />
  </svg>
);

const PrefabsIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M8 2.2l5.2 3v5.6L8 13.8l-5.2-3V5.2z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round" />
    <path d="M8 8l5.2-2.8M8 8L2.8 5.2M8 8v5.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2" />
  </svg>
);

const ScopesIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M5.5 2.75H3v2.5m7.5-2.5H13v2.5m0 5.5v2.5h-2.5m-5 0H3v-2.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round" />
    <circle cx="8"
            cy="8"
            r="2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3" />
  </svg>
);

const PeopleIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <circle cx="6"
            cy="5"
            r="2.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4" />
    <path d="M2 13v-1a4 4 0 0 1 8 0v1m.5-10a2.2 2.2 0 0 1 0 4.3m1.5 2a3.5 3.5 0 0 1 2 3.2v.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round" />
  </svg>
);

const RolesIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M8 2.4 12.7 4v3.5c0 2.7-2.1 4.5-4.7 6.1C5.4 12 3.3 10.2 3.3 7.5V4zm-2 5.4 1.4 1.4 2.6-2.6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

const FoldIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M9.5 3.5L5 8l4.5 4.5M13 3.5L8.5 8l4.5 4.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

const UnfoldIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M6.5 3.5L11 8l-4.5 4.5M3 3.5L7.5 8 3 12.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round" />
  </svg>
);

const PinIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M9.8 2.2l4 4-1.4 1.4-.7-.7-2.6 2.6.3 2.8-1.4 1.4-2.6-2.6L2.6 14 2 13.4l2.9-2.8-2.6-2.6 1.4-1.4 2.8.3 2.6-2.6-.7-.7z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinejoin="round" />
  </svg>
);

const AssistantIcon = (
  <svg viewBox="0 0 16 16"
       aria-hidden="true">
    <path d="M8 2.2l1.3 3.2 3.2 1.3-3.2 1.3L8 11.2 6.7 8 3.5 6.7l3.2-1.3zM12.5 10.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinejoin="round" />
  </svg>
);

/** the sidebar pinned open — a preference of this browser */
const SIDEBAR_PINNED_KEY = 'mosetta-workbench-sidebar-pinned';

/** the assistant's column open — a preference of this browser */
const ASSISTANT_OPEN_KEY = 'mosetta-workbench-assistant-open';

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(key);
    return raw === null ? fallback : raw === '1';
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // a document that denies storage: the preference lives for the page only
  }
}

const projectNameOf = (host: string): string => host.split(':')[0].split('.')[0] || host;

/** a line of the sidebar's navigation: a link, moving in place */
function NavItem({ active, href, icon, children, testId, tooltip }: { active: boolean; href: string; icon: ReactNode; children: string; testId: string; tooltip?: string }) {
  return (
    <Link className={`workbench__nav-item${active ? ' workbench__nav-item--active' : ''}`}
          href={href}
          data-test-id={testId}
          data-tooltip={tooltip}
          aria-label={children}
          aria-current={active ? 'page' : undefined}>
      <span className="workbench__nav-icon">{icon}</span>
      <span className="workbench__nav-label">{children}</span>
    </Link>
  );
}

interface ISidebarProps {
  view: TWorkbenchView;
  base: string;
  compact: boolean;
  pinned: boolean;
  recent: readonly IRecentEntry[];
  project: IProjectInfo;
  /** whether the site has an assistant — its room is a page of the workbench */
  assistant: boolean;
  onCompact: (compact: boolean) => void;
  onPinned: (pinned: boolean) => void;
}

function Sidebar({ view, base, compact, pinned, recent, project, assistant, onCompact, onPinned }: ISidebarProps) {
  const selectedScope = useSelectedScope();
  const listShown = (kind: ContentKind): boolean => (view.view === 'list' && view.kind === kind)
    || (view.view === 'editor' && view.kind === kind);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const accountMenu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      const menu = accountMenu.current;
      if (menu?.open && !event.composedPath().includes(menu)) menu.open = false;
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, []);
  const signOutHere = async () => {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    try {
      const reply = await fetch('/__mosetta__/identity/logout', { method: 'POST', credentials: 'same-origin', redirect: 'follow' });
      const landed = new URL(reply.url);
      if (!reply.ok || landed.origin !== window.location.origin || landed.pathname !== '/__mosetta__/identity/signed-out') {
        throw new Error('Sign out did not finish. Please try again.');
      }
      window.location.assign(landed.toString());
    } catch {
      setSignOutError('Sign out did not finish. Please try again.');
    } finally {
      setSigningOut(false);
    }
  };
  const signOut = Boolean(project.signedIn && project.authOrigin);
  const accountLogin = project.signedIn?.login ?? (project.described ? 'Not signed in' : 'Local workbench');
  const accountFace = <>
    <Mosaic seed={project.signedIn?.login.toLowerCase() ?? 'mosetta'}
            size={28}
            className="workbench__account-mosaic" />
    <span className="workbench__account-login">{accountLogin}</span>
  </>;
  const name = projectNameOf(project.host);
  const pathTo = (target: 'home' | 'distributions' | 'studio' | 'api' | 'scopes' | 'people' | 'roles' | 'telemetry' | ContentKind): string => scopeHref(pathOfView(base, target === 'home' || target === 'distributions' || target === 'studio' || target === 'api' || target === 'scopes' || target === 'people' || target === 'roles' || target === 'telemetry'
    ? { view: target }
    : { view: 'list', kind: target }).pathname, selectedScope);
  return (
    <nav className={`workbench__sidebar${compact ? ' workbench__sidebar--compact' : ''}`}
         data-test-id="workbench-sidebar"
         data-compact={compact || undefined}
         data-pinned={pinned || undefined}>
      {/* the way back to the platform: every project of this person, the dashboard they came from */}
      {project.platformOrigin ? (
        <a className="workbench__back"
           href={project.platformOrigin}
           data-test-id="workbench-all-projects"
           data-tooltip={compact ? 'All projects' : undefined}
           aria-label="All projects">
          {BackIcon}
          <span className="workbench__nav-label">All projects</span>
        </a>
      ) : null}
      <div className="workbench__sidebar-head">
        <Link className="workbench__project"
              href={pathTo('home')}
              data-test-id="workbench-project"
              aria-label={`${name} — Home`}
              data-tooltip={compact ? `${name} — Home` : undefined}>
          {project.icon ? (
            <img className="workbench__project-icon"
                 src={project.icon}
                 width={24}
                 height={24}
                 alt="" />
          ) : (
            <Mosaic seed={name}
                    size={24} />
          )}
          <span className="workbench__project-name">{name}</span>
        </Link>
        {compact ? null : (
          <>
            <button type="button"
                    className={`workbench__sidebar-button${pinned ? ' workbench__sidebar-button--on' : ''}`}
                    data-test-id="workbench-sidebar-pin"
                    aria-pressed={pinned}
                    aria-label={pinned ? 'Unpin the sidebar' : 'Pin the sidebar open'}
                    data-tooltip={pinned ? 'Unpin: the sidebar folds again when the editor opens' : 'Pin the sidebar open — it never folds on its own'}
                    onClick={() => onPinned(!pinned)}>
              {PinIcon}
            </button>
            <button type="button"
                    className="workbench__sidebar-button"
                    data-test-id="workbench-sidebar-fold"
                    aria-label="Fold the sidebar"
                    data-tooltip="Fold the sidebar to its icons"
                    onClick={() => onCompact(true)}>
              {FoldIcon}
            </button>
          </>
        )}
      </div>
      {compact ? (
        <button type="button"
                className="workbench__sidebar-button workbench__sidebar-button--unfold"
                data-test-id="workbench-sidebar-unfold"
                aria-label="Unfold the sidebar"
                data-tooltip="Unfold the sidebar"
                onClick={() => onCompact(false)}>
          {UnfoldIcon}
        </button>
      ) : null}
      <div className="workbench__nav">
        {!compact && project.capabilities.scopes ? <ScopePicker /> : null}
        <NavItem active={view.view === 'home'}
                 href={pathTo('home')}
                 testId="workbench-nav-home"
                 icon={HomeIcon}
                 tooltip={compact ? 'Home' : undefined}>
          Home
        </NavItem>
        <NavItem active={listShown('pages')}
                 href={pathTo('pages')}
                 testId="workbench-nav-pages"
                 icon={PagesIcon}
                 tooltip={compact ? 'Pages' : undefined}>
          Pages
        </NavItem>
        <NavItem active={listShown('prefabs')}
                 href={pathTo('prefabs')}
                 testId="workbench-nav-prefabs"
                 icon={PrefabsIcon}
                 tooltip={compact ? 'Prefabs' : undefined}>
          Prefabs
        </NavItem>
        <NavItem active={view.view === 'api'}
                 href={pathTo('api')}
                 testId="workbench-nav-api"
                 icon={ApiIcon}
                 tooltip={compact ? 'API — the site\'s addresses for other programs' : 'Addresses other programs connect to: webhooks, feeds, assistants (MCP)'}>
          API
        </NavItem>
        <NavItem active={view.view === 'distributions'}
                 href={pathTo('distributions')}
                 testId="workbench-nav-distributions"
                 icon={DistributionsIcon}
                 tooltip={compact ? 'Tile palettes' : undefined}>
          Tile palettes
        </NavItem>
        {project.capabilities.scopes ? <NavItem active={view.view === 'scopes'}
                                                href={pathTo('scopes')}
                                                testId="workbench-nav-scopes"
                                                icon={ScopesIcon}
                                                tooltip={compact ? 'Scopes' : undefined}>Scopes</NavItem> : null}
        {project.capabilities.telemetry ? <NavItem active={view.view === 'telemetry'}
                                                   href={pathTo('telemetry')}
                                                   testId="workbench-nav-telemetry"
                                                   icon={TelemetryIcon}
                                                   tooltip={compact ? 'Telemetry' : undefined}>Telemetry</NavItem> : null}
        {project.capabilities.members ? <>
          <NavItem active={view.view === 'people'}
                   href={pathTo('people')}
                   testId="workbench-nav-people"
                   icon={PeopleIcon}
                   tooltip={compact ? 'People' : undefined}>People</NavItem>
          <NavItem active={view.view === 'roles'}
                   href={pathTo('roles')}
                   testId="workbench-nav-roles"
                   icon={RolesIcon}
                   tooltip={compact ? 'Roles' : undefined}>Roles</NavItem>
        </> : null}
        {assistant ? (
          <NavItem active={view.view === 'studio'}
                   href={pathTo('studio')}
                   testId="workbench-nav-assistant"
                   icon={AssistantIcon}
                   tooltip={compact ? 'Assistant — ⌘J opens it over any page' : '⌘J opens it over any page'}>
            Assistant
          </NavItem>
        ) : null}
      </div>
      {recent.length > 0 && !compact ? (
        <div className="workbench__recent"
             data-test-id="workbench-recent">
          <div className="workbench__recent-title">Recent</div>
          {recent.map((entry) => (
            <Link key={`${entry.kind}:${entry.page}`}
                  className="workbench__recent-item"
                  href={scopeHref(pathOfView(base, { view: 'editor', kind: entry.kind, page: entry.page }).pathname, selectedScope)}
                  data-recent-kind={entry.kind}
                  data-recent-page={entry.page}
                  data-tooltip={entry.kind === 'prefabs' ? `Open the prefab ${entry.title}` : `Open ${entry.title}`}>
              <span className="workbench__nav-icon">{entry.kind === 'prefabs' ? PrefabsIcon : PagesIcon}</span>
              <span className="workbench__recent-label">{entry.title}</span>
            </Link>
          ))}
        </div>
      ) : null}
      <div className="workbench__account"
           data-test-id="workbench-account">
        {project.signedIn && (project.accountUrl || signOut) ? (
          <details className="workbench__account-menu"
                   ref={accountMenu}
                   onBlur={(event) => {
                     if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
                   }}
                   onKeyDown={(event) => {
                     if (event.key !== 'Escape' || !event.currentTarget.open) return;
                     event.stopPropagation();
                     event.currentTarget.open = false;
                     event.currentTarget.querySelector('summary')?.focus();
                   }}>
            <summary className="workbench__account-face workbench__account-trigger"
                     aria-label={`Account: ${accountLogin}`}>
              {accountFace}
            </summary>
            <div className="workbench__account-panel">
              {project.accountUrl ? <a className="workbench__account-action"
                                       href={project.accountUrl}>Sessions and keys</a> : null}
              {signOut ? <button type="button"
                                 className="workbench__account-action"
                                 aria-disabled={signingOut}
                                 onClick={() => void signOutHere()}>{signingOut ? 'Signing out…' : 'Sign out'}</button> : null}
              {signOutError ? <p className="workbench__account-error"
                                 role="alert">{signOutError}</p> : null}
            </div>
          </details>
        ) : (
          <div className="workbench__account-face"
               data-tooltip={compact ? accountLogin : undefined}>{accountFace}</div>
        )}
      </div>
    </nav>
  );
}

/**
 * The way around in the assistant's room, where no sidebar is drawn — the room is two columns, the
 * conversation and its stage: the project and the way back to Home, the lists as icons.
 */
function StudioNav({ base, project }: { base: string; project: IProjectInfo }) {
  const name = projectNameOf(project.host);
  const selectedScope = useSelectedScope();
  const pathTo = (target: 'home' | 'distributions' | 'api' | ContentKind): string => scopeHref(pathOfView(base, target === 'home' || target === 'distributions' || target === 'api'
    ? { view: target }
    : { view: 'list', kind: target }).pathname, selectedScope);
  return (
    <nav className="workbench__studio-nav"
         data-test-id="studio-nav">
      <Link className="workbench__studio-home"
            href={pathTo('home')}
            data-test-id="studio-nav-home"
            data-tooltip="Back to Home">
        <span className="workbench__nav-icon">{BackIcon}</span>
        {project.icon ? (
          <img className="workbench__project-icon"
               src={project.icon}
               width={20}
               height={20}
               alt="" />
        ) : (
          <Mosaic seed={name}
                  size={20} />
        )}
        <span className="workbench__studio-name">{name}</span>
      </Link>
      <span className="workbench__studio-links">
        <Link className="workbench__studio-link"
              href={pathTo('pages')}
              data-test-id="studio-nav-pages"
              aria-label="Pages"
              data-tooltip="Pages">{PagesIcon}</Link>
        <Link className="workbench__studio-link"
              href={pathTo('prefabs')}
              data-test-id="studio-nav-prefabs"
              aria-label="Prefabs"
              data-tooltip="Prefabs">{PrefabsIcon}</Link>
        <Link className="workbench__studio-link"
              href={pathTo('api')}
              data-test-id="studio-nav-api"
              aria-label="API"
              data-tooltip="API">{ApiIcon}</Link>
        <Link className="workbench__studio-link"
              href={pathTo('distributions')}
              data-test-id="studio-nav-palettes"
              aria-label="Tile palettes"
              data-tooltip="Tile palettes">{DistributionsIcon}</Link>
      </span>
    </nav>
  );
}

// ---- the shell ---------------------------------------------------------------------------------

/** the recent list as a store: this window's localStorage, re-read on every write */
function useRecent(): readonly IRecentEntry[] {
  const [held, setHeld] = useState<readonly IRecentEntry[]>(() => readRecent(window));
  useEffect(() => subscribeRecent(window, () => setHeld(readRecent(window))), []);
  return held;
}

const subscribeToHistory = (listen: () => void): (() => void) => {
  window.addEventListener('popstate', listen);
  return () => window.removeEventListener('popstate', listen);
};
const readSearch = (): string => window.location.search;
const noSearch = (): string => '';

/** the shell's DI scope: the tools of its `tools` slot, read afresh by whoever asks */
function useToolsScope() {
  const di = useDi(DI_CONTAINER_TOKEN);
  const parentScope = useDiScope();
  const tools = toolNodesOf(useChildEntries().map((entry) => entry.node));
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

function Shell() {
  const route = useRoute();
  const project = useProjectInfo();
  const children = useChildren({ max: 'many' });
  const toolsScope = useToolsScope();
  // which page of the workbench shows: the address says (the route's path, else the location's)
  const pathname = route?.path ?? window.location.pathname;
  const base = basePathOf(route?.pattern ?? null, pathname);
  const search = useSyncExternalStore(subscribeToHistory, readSearch, noSearch);
  const view = parseWorkbenchPath(pathname, base, new URLSearchParams(route?.search ?? search));
  const editor = view.view === 'editor';
  // the assistant's own room: the conversation beside its stage, in the page's place
  const studio = view.view === 'studio';
  const router = useDiOptional(ROUTER_TOKEN);
  const goTo = useCallback((target: TWorkbenchView): void => {
    const path = pathOfView(base, target).pathname;
    if (router?.active) void router.navigate(path);
    else window.location.assign(path);
  }, [base, router]);
  // The editor and narrow viewports fold the sidebar to its icons unless it is pinned.
  const [pinned, setPinned] = useState(() => readFlag(SIDEBAR_PINNED_KEY, false));
  const [compact, setCompact] = useState(() => !pinned && (editor || window.innerWidth <= 640));
  const [wasEditor, setWasEditor] = useState(editor);
  if (wasEditor !== editor) {
    setWasEditor(editor);
    if (!pinned) setCompact(editor || window.innerWidth <= 640);
  }
  useEffect(() => {
    if (pinned || editor) return undefined;
    const narrow = window.matchMedia?.('(max-width: 640px)');
    const update = (event: MediaQueryListEvent) => setCompact(event.matches);
    narrow?.addEventListener('change', update);
    return () => narrow?.removeEventListener('change', update);
  }, [pinned, editor]);
  const recent = useRecent();
  const onPinned = useCallback((next: boolean): void => {
    setPinned(next);
    writeFlag(SIDEBAR_PINNED_KEY, next);
    if (next) setCompact(false);
  }, []);
  // the assistant: offered where the platform has one, open as this browser left it
  const [assistantOpen, setAssistantOpen] = useState(() => readFlag(ASSISTANT_OPEN_KEY, true));
  const [assistantWorking, setAssistantWorking] = useState(false);
  const toggleAssistant = useCallback((): void => {
    setAssistantOpen((open) => {
      writeFlag(ASSISTANT_OPEN_KEY, !open);
      return !open;
    });
  }, []);
  const closeAssistant = useCallback((): void => {
    setAssistantOpen(false);
    writeFlag(ASSISTANT_OPEN_KEY, false);
  }, []);
  // a site just made to move another one in: its first task taken once, the assistant set to it, and
  // the steps line kept for this tab until it is put away
  const [starter, setStarter] = useState<string | null>(null);
  const [onboarding, setOnboarding] = useState(readOnboarding);
  const takeTask = useServerActionCall(takeTaskToken);
  const expandAssistant = useCallback((): void => goTo({ view: 'studio' }), [goTo]);
  const dismissOnboarding = useCallback((): void => {
    writeOnboarding(null);
    setOnboarding(null);
  }, []);
  const site = project.host.split('.')[0];
  const domainHref = project.platformOrigin && site ? `${project.platformOrigin}/sites/${encodeURIComponent(site)}/domain` : null;
  // ⌘J / Ctrl+J opens and closes it wherever the focus is
  // the assistant and dictation are parts palettes play (each says so itself): a palette whose
  // server runs at another site first, then a palette the site holds as code — never the host
  const palettesState = useRolePalettesState(project);
  const assistantPath = roleRouteOf(palettesState.palettes, 'assistant');
  const transcribeAction = roleRouteOf(palettesState.palettes, 'transcribe');
  const hasAssistant = Boolean(assistantPath);
  // the person's conversations are the editor's own memory module's (kept in the site's content)
  const assistantHost = useMemo(() => (assistantPath ? { assistant: assistantPath, conversations: true, transcribeAction } : null),
    [assistantPath, transcribeAction]);
  useEffect(() => {
    // taken at most once, only after the assistant is ready to receive it: the task is gone from the site once taken
    if (!project.described || !project.signedIn || !assistantHost || !new URLSearchParams(window.location.search).has(ONBOARDING_PARAM)) return;
    window.history.replaceState(window.history.state, '', withoutOnboardingParam(window.location.href));
    void takeOnboarding(() => takeTask({})).then((taken) => {
      if (!taken) return;
      const line = { from: taken.from };
      writeOnboarding(line);
      setOnboarding(line);
      setAssistantOpen(true);
      writeFlag(ASSISTANT_OPEN_KEY, true);
      setStarter(taken.task);
      // the site is built in the assistant's room: its work shows beside the conversation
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
  const selectedScope = useSelectedScope();
  return (
    <TooltipHost>
      <div className="workbench"
           data-test-id="workbench"
           data-view={view.view}
           data-kind={view.view === 'list' || view.view === 'editor' ? view.kind : undefined}
           data-assistant={hasAssistant && (assistantOpen || studio) ? (studio ? 'studio' : editor ? 'tree' : 'bottom') : undefined}>
        {/* the assistant's room is two columns — the conversation and its stage: no sidebar there */}
        {studio ? null : (
          <Sidebar view={view}
                   base={base}
                   compact={compact}
                   pinned={pinned}
                   recent={recent}
                   project={project}
                   assistant={hasAssistant}
                   onCompact={setCompact}
                   onPinned={onPinned} />
        )}
        <ProvideDiScope scope={toolsScope}>
          <main className="workbench__main"
                data-test-id="workbench-main">
            {studio ? null : children}
            {/* the assistant at work: what it changes shows through, nothing can be changed under it */}
            {assistantWorking && !studio ? (
              <div className="workbench__frozen"
                   data-test-id="workbench-frozen">
                <span className="workbench__frozen-note">The assistant is working…</span>
              </div>
            ) : null}
            {/* an island over the page: over the tree in the editor, at the bottom elsewhere — or the
                room of its own; one panel in one place, so a move between them keeps its turn going */}
            {assistantHost && (assistantOpen || studio || assistantWorking) ? <AssistantPanel placement={studio ? 'studio' : editor ? 'tree' : 'bottom'}
                                                                                              host={assistantHost}
                                                                                              onClose={closeAssistant}
                                                                                              onWorking={setAssistantWorking}
                                                                                              starter={starter}
                                                                                              onExpand={expandAssistant}
                                                                                              nav={studio ? <StudioNav base={base}
                                                                                                                       project={project} /> : null}
                                                                                              onboarding={onboarding ? { ...onboarding, domainHref, onDismiss: dismissOnboarding } : null} /> : null}
            {studio && !assistantHost ? (
              <div className="workbench__studio-fallback"
                   data-test-id="studio-fallback">
                <StudioNav base={base}
                           project={project} />
                <div className="workbench__studio-status"
                     role={palettesState.loading ? 'status' : 'alert'}>
                  {palettesState.loading ? (
                    <>
                      <span className="workbench__spinner"
                            aria-hidden="true" />
                      <p className="workbench__studio-message">Connecting the assistant…</p>
                    </>
                  ) : (
                    <>
                      <p className="workbench__studio-message">
                        {palettesState.failed
                          ? `Could not connect the assistant (${palettesState.failed}).`
                          : 'No assistant is connected to this site yet.'}
                      </p>
                      <div className="workbench__studio-actions">
                        <button type="button"
                                className="workbench__button"
                                data-test-id="studio-retry"
                                onClick={palettesState.retry}>Try again</button>
                        <Link className="workbench__button workbench__button--ghost"
                              href={scopeHref(pathOfView(base, { view: 'home' }).pathname, selectedScope)}>Back to Home</Link>
                      </div>
                    </>
                  )}
                </div>
              </div>
            ) : null}
          </main>
        </ProvideDiScope>
      </div>
    </TooltipHost>
  );
}

function PreviewShell() {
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

function WorkbenchBlock() {
  // Inside a preview, omit the interactive sidebar, assistant, and hotkeys while still rendering
  // child tiles so non-editor workbench pages (e.g. telemetry) preview cleanly; workbenchEditor
  // and canvas keep their own anti-recursion guards.
  if (useIsPreviewMode()) {
    return <PreviewShell />;
  }
  if (typeof window === 'undefined') return null; // nothing to show a server: the shell is the browser's
  return <Shell />;
}

export default markInternalTile(defineComponentSide({
  Component: WorkbenchBlock,
  defaultSettings() {
    return {};
  },
}));
