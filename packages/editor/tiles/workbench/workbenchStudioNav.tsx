// Top navigation bar and unavailable/loading fallback for the full-screen assistant studio room.
import type { ReactElement } from 'react';
import { Link } from '@mosetta/react';
import { Mosaic } from '@mosetta/ui';
import type { TContentKind } from '@mosetta/content';
import type { IRolePalettesState } from './paletteRoles';
import type { IProjectInfo } from './projectInfo';
import { useSelectedScope } from './selectedScope';
import { WorkbenchAddress } from './workbenchAddress';
import { ApiIcon, BackIcon, DistributionsIcon, PagesIcon, PrefabsIcon, WorkbenchFlags } from './workbenchIcons';

export function StudioNav({ base, project }: { base: string; project: IProjectInfo }): ReactElement {
  const name = WorkbenchFlags.projectNameOf(project.host);
  const selectedScope = useSelectedScope();
  const pathTo = (target: 'home' | 'distributions' | 'api' | TContentKind): string => WorkbenchAddress.scopeHref(WorkbenchAddress.pathOfView(
    base,
    target === 'pages' || target === 'prefabs' ? { view: 'list', kind: target } : { view: target },
  ).pathname, selectedScope);
  return (
    <nav className="workbench__studio-nav"
         data-test-id="studio-nav">
      <Link className="workbench__studio-home"
            href={pathTo('home')}
            data-test-id="studio-nav-home"
            data-tooltip="Back to Home">
        <span className="workbench__nav-icon">{BackIcon}</span>
        {project.icon ? <img className="workbench__project-icon"
                             src={project.icon}
                             width={20}
                             height={20}
                             alt="" /> : <Mosaic seed={name}
                                                 size={20} />}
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

export function StudioFallback({ base, project, palettesState, selectedScope }: {
  base: string; project: IProjectInfo; palettesState: IRolePalettesState; selectedScope: string;
}): ReactElement {
  return (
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
                    href={WorkbenchAddress.scopeHref(WorkbenchAddress.pathOfView(base, { view: 'home' }).pathname, selectedScope)}>Back to Home</Link>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
