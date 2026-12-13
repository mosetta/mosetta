/**
 * @ui-case workbench.shell.home-and-routes — Shell mounts on Home and routes to Pages view tree
 * @ui-case workbench.shell.sidebar-pin — Sidebar folds to icons in editor, unfolds in lists, and a pin keeps it open
 * @ui-case workbench.shell.tabs-and-history — Multiple draft tabs stay isolated, URL carries open tabs, Back navigates history, closing last tab returns to list
 * @ui-case workbench.shell.quick-picker — Plus button opens quick page picker; pick opens draft; backdrop and Escape close it
 * @ui-case workbench.shell.preview-realm-stub — Workbench inside a preview realm renders a stub without nested iframes
 * @ui-case workbench.shell.theme-toggle — Workbench opens in dark theme by default, toggles light and dark via sidebar button and keyboard, persists choice without affecting preview content
 * @ui-case workbench.shell.navigation-loading — Workbench shows instant progress bar and sidebar pending state on slow navigation, delayed 250ms skeleton without white flash, cancels races on rapid clicks and Back/Forward, and recovers from navigation errors
 */
// Sidebar navigation and recent documents list for WorkbenchShell.
import type { MouseEvent, ReactElement, ReactNode } from 'react';
import { Link } from '@mosetta/react';
import { Mosaic } from '@mosetta/ui';
import type { TContentKind } from '@mosetta/content';
import { ScopePicker } from '../content/scopesView';
import type { IProjectInfo } from './projectInfo';
import type { IRecentEntry } from './recent';
import { useSelectedScope } from './selectedScope';
import { WorkbenchAddress } from './workbenchAddress';
import type { TWorkbenchView } from './workbenchAddress';
import { SidebarAccount } from './workbenchAccount';
import { WorkbenchNavPolicy } from './workbenchNavigation';
import type { IWorkbenchNavigation } from './workbenchNavigation';
import {
  ApiIcon,
  AssistantIcon,
  BackIcon,
  DistributionsIcon,
  DomainsIcon,
  FoldIcon,
  HomeIcon,
  PagesIcon,
  PeopleIcon,
  PinIcon,
  PrefabsIcon,
  RolesIcon,
  ScopesIcon,
  SecretsIcon,
  TelemetryIcon,
  UnfoldIcon,
  WorkbenchFlags,
} from './workbenchIcons';

export interface ISidebarProps {
  readonly view: TWorkbenchView;
  readonly base: string;
  readonly compact: boolean;
  readonly pinned: boolean;
  readonly recent: readonly IRecentEntry[];
  readonly project: IProjectInfo;
  readonly assistant: boolean;
  readonly nav?: IWorkbenchNavigation;
  readonly onCompact: (compact: boolean) => void;
  readonly onPinned: (pinned: boolean) => void;
}
type TNavTarget = 'home' | 'distributions' | 'studio' | 'api' | 'scopes' | 'people' | 'roles' | 'secrets' | 'domains' | 'telemetry' | TContentKind;

function viewOfNavTarget(target: TNavTarget): TWorkbenchView {
  return target === 'pages' || target === 'prefabs' ? { view: 'list', kind: target } : { view: target };
}
function isPlainLeftClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function NavItem({ active, target, href, icon, children, testId, tooltip, nav }: {
  active: boolean; target: TNavTarget; href: string; icon: ReactNode; children: string;
  testId: string; tooltip?: string; nav?: IWorkbenchNavigation;
}): ReactElement {
  const pending = WorkbenchNavPolicy.matchesPending(href, nav?.pendingHref ?? null);
  const targetView = viewOfNavTarget(target);
  return (
    <Link className={`workbench__nav-item${active ? ' workbench__nav-item--active' : ''}${pending ? ' workbench__nav-item--pending' : ''}`}
          href={href}
          data-test-id={testId}
          data-pending={pending ? 'true' : undefined}
          data-tooltip={tooltip}
          aria-label={children}
          aria-busy={pending || undefined}
          aria-current={active ? 'page' : undefined}
          onMouseEnter={() => nav?.prefetch(href, targetView)}
          onFocus={() => nav?.prefetch(href, targetView)}
          onClick={(event) => {
            if (!nav || !isPlainLeftClick(event)) return;
            event.preventDefault();
            void nav.navigate(href, targetView);
          }}>
      <span className="workbench__nav-icon">{icon}</span>
      <span className="workbench__nav-label">{children}</span>
    </Link>
  );
}

function SidebarRecent({ recent, base, selectedScope }: { recent: readonly IRecentEntry[]; base: string; selectedScope: string }): ReactElement {
  return (
    <div className="workbench__recent"
         data-test-id="workbench-recent">
      <div className="workbench__recent-title">Recent</div>
      {recent.map((entry) => (
        <Link key={`${entry.kind}:${entry.page}`}
              className="workbench__recent-item"
              href={WorkbenchAddress.scopeHref(WorkbenchAddress.pathOfView(base, { view: 'editor', kind: entry.kind, page: entry.page }).pathname, selectedScope)}
              data-recent-kind={entry.kind}
              data-recent-page={entry.page}
              data-tooltip={entry.kind === 'prefabs' ? `Open the prefab ${entry.title}` : `Open ${entry.title}`}>
          <span className="workbench__nav-icon">{entry.kind === 'prefabs' ? PrefabsIcon : PagesIcon}</span>
          <span className="workbench__recent-label">{entry.title}</span>
        </Link>
      ))}
    </div>
  );
}

function SidebarCapabilityLinks({ view, project, compact, assistant, pathTo, nav }: {
  view: TWorkbenchView; project: IProjectInfo; compact: boolean; assistant: boolean; pathTo: (target: TNavTarget) => string; nav?: IWorkbenchNavigation;
}): ReactElement {
  return (
    <>
      {project.capabilities.scopes ? <NavItem active={view.view === 'scopes'}
                                              target="scopes"
                                              href={pathTo('scopes')}
                                              testId="workbench-nav-scopes"
                                              icon={ScopesIcon}
                                              nav={nav}
                                              tooltip={compact ? 'Scopes' : undefined}>Scopes</NavItem> : null}
      {project.capabilities.telemetry ? <NavItem active={view.view === 'telemetry'}
                                                 target="telemetry"
                                                 href={pathTo('telemetry')}
                                                 testId="workbench-nav-telemetry"
                                                 icon={TelemetryIcon}
                                                 nav={nav}
                                                 tooltip={compact ? 'Telemetry' : undefined}>Telemetry</NavItem> : null}
      {project.capabilities.members ? (
        <>
          <NavItem active={view.view === 'people'}
                   target="people"
                   href={pathTo('people')}
                   testId="workbench-nav-people"
                   icon={PeopleIcon}
                   nav={nav}
                   tooltip={compact ? 'People' : undefined}>People</NavItem>
          <NavItem active={view.view === 'roles'}
                   target="roles"
                   href={pathTo('roles')}
                   testId="workbench-nav-roles"
                   icon={RolesIcon}
                   nav={nav}
                   tooltip={compact ? 'Roles' : undefined}>Roles</NavItem>
        </>
      ) : null}
      {assistant ? (
        <NavItem active={view.view === 'studio'}
                 target="studio"
                 href={pathTo('studio')}
                 testId="workbench-nav-assistant"
                 icon={AssistantIcon}
                 nav={nav}
                 tooltip={compact ? 'Assistant' : undefined}>Assistant</NavItem>
      ) : null}
    </>
  );
}

function SidebarNavLinks({ view, project, compact, assistant, pathTo, nav }: {
  view: TWorkbenchView; project: IProjectInfo; compact: boolean; assistant: boolean; pathTo: (target: TNavTarget) => string; nav?: IWorkbenchNavigation;
}): ReactElement {
  const listShown = (kind: TContentKind): boolean => (view.view === 'list' && view.kind === kind) || (view.view === 'editor' && view.kind === kind);
  return (
    <div className="workbench__nav">
      {!compact && project.capabilities.scopes ? <ScopePicker /> : null}
      <NavItem active={view.view === 'home'}
               target="home"
               href={pathTo('home')}
               testId="workbench-nav-home"
               icon={HomeIcon}
               nav={nav}
               tooltip={compact ? 'Home' : undefined}>Home</NavItem>
      <NavItem active={listShown('pages')}
               target="pages"
               href={pathTo('pages')}
               testId="workbench-nav-pages"
               icon={PagesIcon}
               nav={nav}
               tooltip={compact ? 'Pages' : undefined}>Pages</NavItem>
      <NavItem active={listShown('prefabs')}
               target="prefabs"
               href={pathTo('prefabs')}
               testId="workbench-nav-prefabs"
               icon={PrefabsIcon}
               nav={nav}
               tooltip={compact ? 'Prefabs' : undefined}>Prefabs</NavItem>
      <NavItem active={view.view === 'api'}
               target="api"
               href={pathTo('api')}
               testId="workbench-nav-api"
               icon={ApiIcon}
               nav={nav}
               tooltip={compact ? 'API — the site\'s addresses for other programs' : 'Addresses other programs connect to: webhooks, feeds, assistants (MCP)'}>API</NavItem>
      <NavItem active={view.view === 'distributions'}
               target="distributions"
               href={pathTo('distributions')}
               testId="workbench-nav-distributions"
               icon={DistributionsIcon}
               nav={nav}
               tooltip={compact ? 'Tile palettes' : undefined}>Tile palettes</NavItem>
      {([['domains', 'Domains', DomainsIcon], ['secrets', 'Secrets', SecretsIcon]] as const).map(([target, title, icon]) => (
        <NavItem key={target}
                 active={view.view === target}
                 target={target}
                 href={pathTo(target)}
                 testId={`workbench-nav-${target}`}
                 icon={icon}
                 nav={nav}
                 tooltip={compact ? title : undefined}>{title}</NavItem>
      ))}
      <SidebarCapabilityLinks view={view}
                              project={project}
                              compact={compact}
                              assistant={assistant}
                              pathTo={pathTo}
                              nav={nav} />
    </div>
  );
}

export function Sidebar({ view, base, compact, pinned, recent, project, assistant, nav, onCompact, onPinned }: ISidebarProps): ReactElement {
  const selectedScope = useSelectedScope();
  const name = WorkbenchFlags.projectNameOf(project.host);
  const pathTo = (target: TNavTarget): string => WorkbenchAddress.scopeHref(
    WorkbenchAddress.pathOfView(base, viewOfNavTarget(target)).pathname,
    selectedScope,
  );
  return (
    <nav className={`workbench__sidebar${compact ? ' workbench__sidebar--compact' : ''}`}
         data-test-id="workbench-sidebar"
         data-compact={compact || undefined}
         data-pinned={pinned || undefined}>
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
          {project.icon ? <img className="workbench__project-icon"
                               src={project.icon}
                               width={24}
                               height={24}
                               alt="" /> : <Mosaic seed={name}
                                                   size={24} />}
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
                    onClick={() => onPinned(!pinned)}>{PinIcon}</button>
            <button type="button"
                    className="workbench__sidebar-button"
                    data-test-id="workbench-sidebar-fold"
                    aria-label="Fold the sidebar"
                    data-tooltip="Fold the sidebar to its icons"
                    onClick={() => onCompact(true)}>{FoldIcon}</button>
          </>
        )}
      </div>
      {compact ? (
        <button type="button"
                className="workbench__sidebar-button workbench__sidebar-button--unfold"
                data-test-id="workbench-sidebar-unfold"
                aria-label="Unfold the sidebar"
                data-tooltip="Unfold the sidebar"
                onClick={() => onCompact(false)}>{UnfoldIcon}</button>
      ) : null}
      <SidebarNavLinks view={view}
                       project={project}
                       compact={compact}
                       assistant={assistant}
                       pathTo={pathTo}
                       nav={nav} />
      {recent.length > 0 && !compact ? <SidebarRecent recent={recent}
                                                      base={base}
                                                      selectedScope={selectedScope} /> : null}
      <SidebarAccount project={project}
                      compact={compact} />
    </nav>
  );
}
