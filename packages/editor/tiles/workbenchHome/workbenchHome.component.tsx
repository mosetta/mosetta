/**
 * @ui-surface workbench.home — Workbench project home, notes, icon, and repository status
 * @ui-case workbench.home.notes-and-icon [browser] — Owner updates Project Notes and uploads Site Icon on Workbench Home
 */
// HOME of the workbench: the project — its name and addresses, the site itself as
// it is published, and beside it what is worth knowing at a glance. One page under
// `/workbench/{...rest}`: whatever the sidebar's links name that no other page answers lands here.
import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { defineComponentSide, Link, markInternalTile, useIsPreviewMode, useRoute } from '@mosetta/react';
import { useServerAction } from '@mosetta/react/server-action';
import { listPagesToken } from '../content/contentCommon';
import type { IPageListEntry } from '../content/contentCommon';
import '../content/workbenchScale.css';
import './workbenchHome.css';
import { WorkbenchAddress } from '../workbench/workbenchAddress';
import { IProjectInfo, useProjectInfo } from '../workbench/projectInfo';
import { RolePalettesContext, roleRouteOf, useRolePalettes } from '../workbench/paletteRoles';
import type { IRolePalette } from '../workbench/paletteRoles';
import { ResourcesCard } from './resources';
import { NotesCard } from './notes';
import { ProjectIcon } from './projectIcon';
import { JournalCard } from './journal';
import { PeopleCard } from './people';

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

/** the screen the Home preview shows the site on: a common desktop, 16:10 */
const DESKTOP_WIDTH = 1440;
const DESKTOP_HEIGHT = 900;

function HomePreviewCard({ base }: { base: string }): ReactElement {
  const [frameLoaded, setFrameLoaded] = useState(false);
  const [previewBox, setPreviewBox] = useState<HTMLDivElement | null>(null);
  const [previewSize, setPreviewSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  useEffect(() => {
    if (!previewBox) return undefined;
    const measure = (): void => setPreviewSize({ width: previewBox.clientWidth, height: previewBox.clientHeight });
    measure();
    const Observer = previewBox.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return undefined;
    const observer = new Observer(measure);
    observer.observe(previewBox);
    return () => observer.disconnect();
  }, [previewBox]);
  const previewScale = previewSize.width ? Math.min(previewSize.width / DESKTOP_WIDTH, previewSize.height / DESKTOP_HEIGHT) : 1;
  return (
    <section className="workbench__home-card">
      <div className="workbench__home-card-head">
        <span className="workbench__home-card-title">The home page, as published</span>
        <span className="workbench__home-card-actions">
          <a className="workbench__button workbench__button--ghost"
             href="/"
             target="_blank"
             rel="noreferrer">
            Open the site
          </a>
          <Link className="workbench__button"
                href={`${base}/pages`}>
            Edit the pages
          </Link>
        </span>
      </div>
      {/* the live site, as a reader gets it: the editor's own window keeps nothing of it */}
      <div ref={setPreviewBox}
           className={`workbench__home-preview${frameLoaded ? '' : ' workbench__home-preview--loading'}`}
           data-test-id="workbench-home-preview"
           data-loaded={frameLoaded || undefined}
           data-preview-scale={previewScale.toFixed(3)}>
        <iframe className="workbench__home-frame"
                title="The site's home page"
                src="/"
                loading="lazy"
                style={{ width: `${DESKTOP_WIDTH}px`, height: `${DESKTOP_HEIGHT}px`, transform: `scale(${previewScale})` }}
                onLoad={() => setFrameLoaded(true)} />
        {frameLoaded ? null : (
          <div className="workbench__home-veil"
               aria-label="Loading the home page">
            <span className="workbench__spinner" />
          </div>
        )}
      </div>
    </section>
  );
}

function HomeRoutesCard({ live, base }: { live: readonly IPageListEntry[]; base: string }): ReactElement | null {
  if (!live.length) return null;
  return (
    <div className="workbench__home-fact workbench__home-routes">
      <span className="workbench__home-fact-label">live routes</span>
      <ul className="workbench__home-route-list">
        {live.slice(0, 10).map((page) => (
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
        {live.length > 10 ? (
          <li className="workbench__home-route-more">…and {live.length - 10} more — see the pages</li>
        ) : null}
      </ul>
    </div>
  );
}

function HomeStatsRow({ base, listed, liveCount, drafts, prefabCount }: {
  base: string;
  listed: boolean;
  liveCount: number;
  drafts: number;
  prefabCount: number | null;
}): ReactElement {
  const draftSummary = listed && drafts ? ` · ${drafts} ${drafts === 1 ? 'draft' : 'drafts'} in progress` : '';
  return (
    <div className="workbench__home-fact-row">
      <Link className="workbench__home-fact workbench__home-fact--button"
            href={`${base}/pages`}>
        <span className="workbench__home-fact-value">{listed ? liveCount : '…'}</span>
        <span className="workbench__home-fact-label">published {liveCount === 1 ? 'page' : 'pages'}{draftSummary}</span>
      </Link>
      <Link className="workbench__home-fact workbench__home-fact--button"
            href={`${base}/prefabs`}>
        <span className="workbench__home-fact-value">{prefabCount ?? '…'}</span>
        <span className="workbench__home-fact-label">{prefabCount === 1 ? 'prefab' : 'prefabs'}</span>
      </Link>
    </div>
  );
}

function HomeFactsAside({ project, base, origin, hasAssistant, listed, prefabCount }: {
  project: IProjectInfo;
  base: string;
  origin: string;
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
                    prefabCount={prefabCount} />
      <div className="workbench__home-fact">
        <span className="workbench__home-fact-value workbench__home-fact-value--address">
          {project.publicOrigin ? bareAddressOf(project.publicOrigin) : bareAddressOf(origin)}
        </span>
        <span className="workbench__home-fact-label">
          {project.publicOrigin ? 'the public address — readers get the pages there' : 'the address readers get the pages at'}
        </span>
      </div>
      <HomeRoutesCard live={live}
                      base={base} />
      {project.signedIn ? <NotesCard /> : null}
      {project.signedIn ? <ResourcesCard repositories={project.capabilities.repositories ?? null} /> : null}
      {project.signedIn && project.capabilities.members ? <PeopleCard /> : null}
      {project.signedIn ? <JournalCard /> : null}
    </aside>
  );
}

/** Home: the project header, live preview card, and at-a-glance facts sidebar. */
function HomeView({ project, base, palettes }: { project: IProjectInfo; base: string; palettes: readonly IRolePalette[] }): ReactElement {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const addresses = [origin, ...(project.publicOrigin && project.publicOrigin !== origin ? [project.publicOrigin] : [])];
  const pages = useServerAction({ token: listPagesToken, input: { kind: 'pages' } });
  const prefabs = useServerAction({ token: listPagesToken, input: { kind: 'prefabs' } });
  const listed = pages.isSuccess() && pages.serverData.ok ? pages.serverData.pages : null;
  const prefabCount = prefabs.isSuccess() && prefabs.serverData.ok ? prefabs.serverData.pages.length : null;
  return (
    <div className="workbench__home"
         data-test-id="workbench-home">
      <header className="workbench__home-head">
        <ProjectIcon name={projectNameOf(project.host)}
                     icon={project.icon}
                     editable={Boolean(project.signedIn)}
                     draw={project.signedIn ? roleRouteOf(palettes, 'icon') : null} />
        <div>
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
      <div className="workbench__home-body">
        <HomePreviewCard base={base} />
        <HomeFactsAside project={project}
                        base={base}
                        origin={origin}
                        hasAssistant={Boolean(roleRouteOf(palettes, 'assistant'))}
                        listed={listed}
                        prefabCount={prefabCount} />
      </div>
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
  const base = WorkbenchAddress.basePathOf(route?.pattern ?? null, window.location.pathname);
  if (palettes === null) return <StandaloneHome project={project}
                                                base={base} />;
  return <HomeView project={project}
                   base={base}
                   palettes={palettes} />;
}

export default markInternalTile(defineComponentSide({
  Component: HomeBlock,
  defaultSettings() {
    return {};
  },
}));
