// HOME of the workbench (ADR-0051 §4): the project — its name and addresses, the site itself as
// it is published, and beside it what is worth knowing at a glance. One page under
// `/workbench/{...rest}`: whatever the sidebar's links name that no other page answers lands here.
import { defineComponentSide, Link, markInternalTile } from '@mosetta/react';
import { useIsPreviewMode, useRoute } from '@mosetta/react';
import { useEffect, useState } from 'react';
import { useServerAction } from '@mosetta/react/server-action';
import { listPagesToken } from '../content/contentCommon';
import '../content/workbenchScale.css';
import './workbenchHome.css';
import { basePathOf } from '../workbench/workbenchAddress';
import { IProjectInfo, useProjectInfo } from '../workbench/projectInfo';
import { roleRouteOf, useRolePalettes } from '../workbench/paletteRoles';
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

/** the screen the Home preview shows the site on: a common desktop, 16:10 */
const DESKTOP_WIDTH = 1440;
const DESKTOP_HEIGHT = 900;

/**
 * Home: the project — its name and addresses, the site itself as it is published (half the
 * width: a window, not a wall), and beside it what is worth knowing at a glance: how many pages
 * are live and how many drafts are in progress, the prefabs, the public address, the live routes
 * each a step into the editor. The site's frame loads behind a blur and a spinner — a blank
 * white card while a page loads reads as broken.
 */
function HomeView({ project, base }: { project: IProjectInfo; base: string }) {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const addresses = [origin, ...(project.publicOrigin && project.publicOrigin !== origin ? [project.publicOrigin] : [])];
  // the listings the pages views hold already (the same cache entries) — counted here
  const pages = useServerAction({ token: listPagesToken, input: { kind: 'pages' } });
  const prefabs = useServerAction({ token: listPagesToken, input: { kind: 'prefabs' } });
  const listed = pages.isSuccess() && pages.serverData.ok ? pages.serverData.pages : null;
  const prefabList = prefabs.isSuccess() && prefabs.serverData.ok ? prefabs.serverData.pages : null;
  const live = listed?.filter((page) => page.meta.live != null && !page.meta.locked) ?? [];
  const drafts = listed?.reduce((sum, page) => sum + page.drafts.length, 0) ?? 0;
  // the parts palettes play for the site: the assistant's room is offered where one is the assistant, an icon drawn where one draws
  const palettes = useRolePalettes(project);
  const [frameLoaded, setFrameLoaded] = useState(false);
  // the site believes it is on a desktop screen (DESKTOP_WIDTH wide) and is scaled down into its
  // half of the page: a page honestly squeezed into half a screen looks like a phone's, which is
  // not what the author published
  const [previewBox, setPreviewBox] = useState<HTMLDivElement | null>(null);
  const [previewSize, setPreviewSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  useEffect(() => {
    if (!previewBox) return undefined;
    const measure = () => setPreviewSize({ width: previewBox.clientWidth, height: previewBox.clientHeight });
    measure();
    const Observer = previewBox.ownerDocument.defaultView?.ResizeObserver;
    if (!Observer) return undefined;
    const observer = new Observer(measure);
    observer.observe(previewBox);
    return () => observer.disconnect();
  }, [previewBox]);
  const previewScale = previewSize.width ? Math.min(previewSize.width / DESKTOP_WIDTH, previewSize.height / DESKTOP_HEIGHT) : 1;
  const bare = (address: string) => address.replace(/^https?:\/\//, '');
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
                {bare(address)}
                {OutIcon}
              </a>
            ))}
          </div>
        </div>
      </header>
      <div className="workbench__home-body">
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
        <aside className="workbench__home-facts"
               data-test-id="workbench-home-facts">
          {/* the assistant's room: the way in for whoever would rather say what they want */}
          {roleRouteOf(palettes, 'assistant') && project.signedIn ? (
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
          <div className="workbench__home-fact-row">
            <Link className="workbench__home-fact workbench__home-fact--button"
                  href={`${base}/pages`}>
              <span className="workbench__home-fact-value">{listed ? live.length : '…'}</span>
              <span className="workbench__home-fact-label">published {live.length === 1 ? 'page' : 'pages'}{listed && drafts ? ` · ${drafts} ${drafts === 1 ? 'draft' : 'drafts'} in progress` : ''}</span>
            </Link>
            <Link className="workbench__home-fact workbench__home-fact--button"
                  href={`${base}/prefabs`}>
              <span className="workbench__home-fact-value">{prefabList ? prefabList.length : '…'}</span>
              <span className="workbench__home-fact-label">{prefabList?.length === 1 ? 'prefab' : 'prefabs'}</span>
            </Link>
          </div>
          <div className="workbench__home-fact">
            <span className="workbench__home-fact-value workbench__home-fact-value--address">
              {project.publicOrigin ? bare(project.publicOrigin) : bare(origin)}
            </span>
            <span className="workbench__home-fact-label">
              {project.publicOrigin ? 'the public address — readers get the pages there' : 'the address readers get the pages at'}
            </span>
          </div>
          {live.length > 0 ? (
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
          ) : null}
          {project.signedIn ? <NotesCard /> : null}
          {project.signedIn ? <ResourcesCard repositories={project.capabilities.repositories ?? null} /> : null}
          {project.signedIn && project.capabilities.members ? (
            <PeopleCard path={project.capabilities.members}
                        via={project.signedIn.via} />
          ) : null}
          {project.signedIn ? <JournalCard /> : null}
        </aside>
      </div>
    </div>
  );
}


function HomeBlock() {
  const route = useRoute();
  const project = useProjectInfo();
  const preview = useIsPreviewMode();
  if (preview) {
    return <div className="workbench__home workbench__home--bare"
                data-workbench-preview-stub>Home inside a preview does not load the site</div>;
  }
  if (typeof window === 'undefined') return null; // the facts and the frame are the browser's
  return <HomeView project={project}
                   base={basePathOf(route?.pattern ?? null, window.location.pathname)} />;
}

export default markInternalTile(defineComponentSide({
  Component: HomeBlock,
  defaultSettings() {
    return {};
  },
}));
