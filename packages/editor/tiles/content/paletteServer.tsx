// WHERE A PALETTE'S SERVER RUNS: locally as this site's code, served from its publisher,
// or served by this site for others.
import type { ReactElement } from 'react';
import type { TWorkbenchRoles } from '@mosetta/content/workbench';
import { Link } from '@mosetta/react';
import './workbenchPage.css';
import { ApiOffersModel } from './apiClient';
import { AddPalette } from './paletteServerAdd';
import { PaletteServerModel, usePaletteServers } from './paletteServerClient';
import type { IPaletteServers } from './paletteServerClient';
import { RoleChips, ServerAtPublisher, ServerForOthers } from './paletteServerViews';

export { usePaletteServers } from './paletteServerClient';
export type { IPaletteServers } from './paletteServerClient';

/** where a palette's server runs, as the host of its publisher — null: on this site (or nowhere) */
export function servedFrom(servers: IPaletteServers, namespace: string): string | null {
  const taken = servers.listed?.services.find((s) => s.brand === namespace);
  return taken ? PaletteServerModel.hostOf(taken.publisher) : null;
}

/** the palettes whose server runs at their publisher — the version each was added at */
export const takenPalettes = (servers: IPaletteServers): readonly { readonly brand: string; readonly version: string }[] => servers.listed?.services ?? [];

/** @deprecated Use PaletteServerModel.paletteHref(...) instead. */
export function paletteHref(namespace?: string): string {
  return PaletteServerModel.paletteHref(namespace);
}

/** @deprecated Use PaletteServerModel.addPaletteHref(...) instead. */
export function addPaletteHref(publisher?: string, brand?: string): string {
  return PaletteServerModel.addPaletteHref(publisher, brand);
}

/** @deprecated Use PaletteServerModel.originOfTyped(...) instead. */
export function originOfTyped(typed: string): string | null {
  return PaletteServerModel.originOfTyped(typed);
}

/**
 * Where a palette's server runs, on its page: at its publisher, here for other sites too,
 * or here as the site's own code.
 */
export function PaletteServer({ namespace, servers, roles }: { namespace: string; servers: IPaletteServers; roles?: TWorkbenchRoles }): ReactElement | null {
  const taken = servers.listed?.services.find((s) => s.brand === namespace);
  if (taken && servers.path) {
    return (
      <ServerAtPublisher taken={taken}
                         path={servers.path}
                         mayChange={servers.listed?.mayChange ?? false}
                         modules={servers.modules} />
    );
  }
  const offer = servers.offered.find((o) => o.brand === namespace);
  if (offer && servers.path) {
    return (
      <ServerForOthers offer={offer}
                       path={servers.path} />
    );
  }
  const own = servers.modules?.some((m) => ApiOffersModel.moduleParts(m.module).palette === namespace);
  return own ? (
    <>
      <p className="palette-server__here"
         data-test-id="palette-server"
         data-server="here">Its server runs on this site, as the site's own code.</p>
      <RoleChips roles={roles} />
    </>
  ) : null;
}

/** the palettes the host gives every site that this one does not have — its owner adds them again */
export function PalettesNotAdded({ servers }: { servers: IPaletteServers }): ReactElement | null {
  const missing = (servers.listed?.defaults ?? []).filter((d) => !d.connected);
  if (!missing.length) return null;
  return (
    <section className="wb-section"
             data-test-id="services-defaults">
      <h2 className="wb-section__title">Given to every site</h2>
      <p className="wb-section__lead">The platform adds these palettes to every site, their server running at their publisher. This one does not have them — it stays so until you add them again.</p>
      <ul className="wb-cards">
        {missing.map((d) => (
          <li key={`${d.publisher}|${d.brand}`}
              className="wb-card"
              data-brand={d.brand}>
            <div className="wb-card__top">
              <span className="wb-card__title">{d.brand}</span>
              <span className="wb-pill">{d.declined ? 'Disconnected' : 'Not added'}</span>
            </div>
            <p className="wb-card__lead">{`Its server runs at ${PaletteServerModel.hostOf(d.publisher)}.`}</p>
            {servers.listed?.mayChange ? (
              <div className="wb-card__foot">
                <span />
                <Link className="wb-button"
                      data-test-id="services-default-connect"
                      href={PaletteServerModel.addPaletteHref(d.publisher, d.brand)}>Add again</Link>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** adding a palette from another site, on a page of its own (`/workbench/palettes/new`) */
export function AddPalettePage(): ReactElement {
  const servers = usePaletteServers();
  const body = (() => {
    if (servers.known && !servers.path) return <p className="wb-note">This site's host adds no palettes from other sites: every palette's server is the site's own code.</p>;
    if (servers.failed) return <p className="wb-problem">{`Could not read the site's palettes: ${servers.failed}`}</p>;
    if (!servers.path || !servers.listed || servers.modules === null) return <p className="wb-note">Reading the site's palettes…</p>;
    return <AddPalette servers={servers} />;
  })();
  return (
    <div className="wb-page wb-page--narrow"
         data-test-id="palette-add-page">
      <Link className="wb-back"
            data-test-id="palette-add-back"
            href={PaletteServerModel.paletteHref()}>All tile palettes</Link>
      {body}
    </div>
  );
}

/** the button on the palettes' list that opens adding one — for the site's owner, where the host can */
export function AddPaletteButton({ servers }: { servers: IPaletteServers }): ReactElement | null {
  return servers.path && servers.listed?.mayChange ? (
    <Link className="wb-button"
          data-test-id="palette-add-open"
          href={PaletteServerModel.addPaletteHref()}>Add from another site</Link>
  ) : null;
}
