// THE SITE'S ADDRESSES — its API (`/workbench/api`): routes of the site answered by a palette's
// handler or action instead of a page. Cards list every address; detail and creation views open on
// their own pages (`/workbench/api/<name>` and `/workbench/api/new`).
import { useEffect, useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import type { IPageDoc } from '@mosetta/content';
import { Link } from '@mosetta/react';
import { NEW_ITEM } from '../workbench/workbenchAddress';
import './apiView.css';
import './workbenchPage.css';
import { NewAddress } from './apiAddressCreate';
import type { IInstallTarget } from './apiAddressCreate';
import { Address } from './apiAddressEdit';
import {
  ApiOffersModel,
  INSTALL_AS_PARAM,
  INSTALL_PARAM,
  useAddressEntries,
  useCatalogCtx,
  useContentCall,
  useSiteOffers,
  useWorkbenchNavigate,
} from './apiClient';
import type { IAddressListed, ICatalogCtx, IOffered } from './apiClient';
import { loadPageToken } from './contentCommon';

export { INSTALL_AS_PARAM, INSTALL_PARAM, useSiteOffers } from './apiClient';
export type { IOffered, IOfferingModule } from './apiClient';

/** @deprecated Use ApiOffersModel.moduleParts(...) instead. */
export function moduleParts(module: string): { palette: string; name: string; version: string } {
  return ApiOffersModel.moduleParts(module);
}

/** @deprecated Use ApiOffersModel.addressNameOf(...) instead. */
export function addressNameOf(route: string, taken: ReadonlySet<string>): string {
  return ApiOffersModel.addressNameOf(route, taken);
}

/** @deprecated Use ApiOffersModel.routeProblem(...) instead. */
export function routeProblem(route: string): string | null {
  return ApiOffersModel.routeProblem(route);
}

/** @deprecated Use ApiOffersModel.apiHref(...) instead. */
export function apiHref(address?: string): string {
  return ApiOffersModel.apiHref(address);
}

function addressCardSummary(doc: IPageDoc | null, offers: readonly IOffered[], live: number | null): { readonly lead: string; readonly meta: string | null } {
  if (!doc) return { lead: live ? 'Reading what answers it…' : 'Nothing answers it until it is published.', meta: null };
  const offered = ApiOffersModel.offeredFor(doc, offers);
  const parts = ApiOffersModel.moduleParts(doc.reference);
  const named = doc.endpoint?.kind === 'action' ? doc.endpoint.action : doc.endpoint?.handler ?? '';
  const lead = offered
    ? `${offered.title}${offered.description ? ` — ${offered.description}` : ''}`
    : `${parts.name}.${named} — no longer among the site's palettes`;
  const meta = `${doc.endpoint?.kind === 'action' ? 'Action' : 'Handler'} of ${parts.palette}`;
  return { lead, meta };
}

/** one address as a card: its route, what answers it, whether it is live — its own page opens it */
function AddressCard({ listed, offers }: { listed: IAddressListed; offers: readonly IOffered[] }): ReactElement {
  const call = useContentCall();
  const [doc, setDoc] = useState<IPageDoc | null>(null);
  useEffect(() => {
    if (!listed.live) return undefined;
    let live = true;
    call<{ page: { doc: IPageDoc } }>(loadPageToken.actionName, { name: listed.name })
      .then(({ page }) => live && setDoc(page.doc))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [listed.name, listed.live]);
  const summary = addressCardSummary(doc, offers, listed.live);
  return (
    <li className="wb-card"
        data-test-id="api-item"
        data-address={listed.name}>
      <div className="wb-card__top">
        <Link className="wb-card__title wb-card__title--mono"
              href={ApiOffersModel.apiHref(listed.name)}>{listed.route ?? listed.name}</Link>
        <span className={`wb-pill${listed.live ? ' wb-pill--on' : ''}`}>{listed.live ? 'Live' : 'Not published'}</span>
      </div>
      <p className="wb-card__lead">{summary.lead}</p>
      <div className="wb-card__foot">
        <span className="wb-card__meta">{summary.meta ?? listed.name}</span>
        <Link className="wb-button"
              data-test-id="api-item-edit"
              href={ApiOffersModel.apiHref(listed.name)}>Edit</Link>
      </div>
    </li>
  );
}

export function ApiView(): ReactElement {
  const offers = useSiteOffers();
  const { entries, failed } = useAddressEntries(0);
  const addresses = useMemo(() => (entries ? ApiOffersModel.listedOf(entries) : []), [entries]);
  const offered = useMemo(() => ApiOffersModel.offeredOf(offers.modules ?? []), [offers.modules]);
  const loading = entries === null || offers.modules === null;
  return (
    <div className="wb-page"
         data-test-id="api-view">
      <div className="wb-page__header">
        <div>
          <h1 className="wb-page__heading">API</h1>
          <p className="wb-page__intro">Addresses of the site that answer with its code instead of a page: a connector for assistants (MCP), a webhook, a feed. Each is published like a page and lives at its own route.</p>
        </div>
        <Link className="wb-button wb-button--main"
              data-test-id="api-new-open"
              href={ApiOffersModel.apiHref(NEW_ITEM)}>New address</Link>
      </div>
      {failed || offers.failed ? <p className="wb-problem">{`Could not read the site's addresses: ${failed ?? offers.failed}`}</p> : null}
      {loading && !failed && !offers.failed ? <p className="wb-note">Reading the site's addresses…</p> : null}
      {!loading ? (
        addresses.length ? (
          <ul className="wb-cards"
              data-test-id="api-list">
            {addresses.map((a) => (
              <AddressCard key={a.name}
                           listed={a}
                           offers={offered} />
            ))}
          </ul>
        ) : (
          <div className="wb-empty"
               data-test-id="api-list">
            <p>No addresses yet. An address is a route of the site answered by a handler one of its palettes offers — a connector for assistants, a webhook.</p>
            <Link className="wb-button wb-button--main"
                  href={ApiOffersModel.apiHref(NEW_ITEM)}>Create the first one</Link>
          </div>
        )
      ) : null}
    </div>
  );
}

function readInstallTarget(): IInstallTarget | null {
  const [module, asked] = (ApiOffersModel.readParam(INSTALL_PARAM) ?? '').split('/');
  const as = ApiOffersModel.readParam(INSTALL_AS_PARAM);
  return module && asked && (as === 'handler' || as === 'action') ? { module, name: asked, as } : null;
}

function AddressPageBody({ name, offered, catalog, taken, install, listed, onCreated, onCancel, onChanged, onDeleted }: {
  name: string;
  offered: readonly IOffered[];
  catalog: ICatalogCtx;
  taken: ReadonlySet<string>;
  install: IInstallTarget | null;
  listed: IAddressListed | null;
  onCreated: (created: string) => void;
  onCancel: () => void;
  onChanged: () => void;
  onDeleted: () => void;
}): ReactElement {
  if (name === NEW_ITEM) {
    return (
      <NewAddress key={`${install?.module ?? ''}/${install?.name ?? ''}`}
                  offers={offered}
                  catalog={catalog}
                  taken={taken}
                  install={install}
                  onCreated={onCreated}
                  onCancel={onCancel} />
    );
  }
  if (listed) {
    return (
      <Address key={listed.name}
               listed={listed}
               offers={offered}
               catalog={catalog}
               onChanged={onChanged}
               onDeleted={onDeleted} />
    );
  }
  return (
    <p className="wb-note"
       data-test-id="api-missing">{`The site has no address called “${name}”.`}</p>
  );
}

/** one address on a page of its own — its settings to change — or a new one (NEW_ITEM) */
export function ApiAddressPage({ name }: { name: string }): ReactElement {
  const offers = useSiteOffers();
  const catalog = useCatalogCtx();
  const go = useWorkbenchNavigate();
  const [round, setRound] = useState(0);
  const { entries, failed } = useAddressEntries(round);
  const [install] = useState<IInstallTarget | null>(readInstallTarget);
  const listed = entries ? ApiOffersModel.listedOf(entries).find((a) => a.name === name) ?? null : null;
  const taken = useMemo(() => new Set([NEW_ITEM, ...(entries ?? []).map((e) => e.name)]), [entries]);
  const offered = useMemo(() => ApiOffersModel.offeredOf(offers.modules ?? []), [offers.modules]);
  const loading = entries === null || offers.modules === null || catalog === null;
  const problem = failed ?? offers.failed;
  return (
    <div className="wb-page wb-page--narrow"
         data-test-id="api-page">
      <Link className="wb-back"
            data-test-id="api-back"
            href={ApiOffersModel.apiHref()}>All addresses</Link>
      {problem ? <p className="wb-problem">{`Could not read the site's addresses: ${problem}`}</p> : null}
      {loading && !problem ? <p className="wb-note">Reading the address…</p> : null}
      {!loading && catalog ? (
        <AddressPageBody name={name}
                         offered={offered}
                         catalog={catalog}
                         taken={taken}
                         install={install}
                         listed={listed}
                         onCreated={(created) => go(ApiOffersModel.apiHref(created), true)}
                         onCancel={() => go(ApiOffersModel.apiHref())}
                         onChanged={() => setRound((n) => n + 1)}
                         onDeleted={() => go(ApiOffersModel.apiHref(), true)} />
      ) : null}
    </div>
  );
}

/**
 * What a palette's server code offers the site — its handlers and its tools — shown in the
 * palette's page with a way to put each to use: Install takes it to the site's API.
 */
export function PaletteOffers({ namespace }: { namespace: string }): ReactElement | null {
  const { modules } = useSiteOffers();
  const own = (modules ?? []).filter((m) => ApiOffersModel.moduleParts(m.module).palette === namespace);
  const handlers = own.flatMap((m) => m.handlers.map((handler) => ({ module: m.module, handler })));
  const tools = own.flatMap((m) => m.actions.filter((a) => a.tool).map((action) => ({ module: m.module, action })));
  const atAddresses = own.flatMap((m) => m.actions.filter((a) => a.address).map((action) => ({ module: m.module, action })));
  if (!handlers.length && !tools.length && !atAddresses.length) return null;
  return (
    <section className="api-offers"
             data-test-id="palette-offers">
      <h2 className="api-offers__title">Server code</h2>
      <p className="api-offers__lead">What this palette's code offers the site: handlers — put one at an address of the site — and actions that offer themselves as tools to assistants.</p>
      <ul className="api-offers__list">
        {handlers.map((h) => (
          <li key={`${h.module}/h/${h.handler.name}`}
              className="api-offers__item">
            <span className="api-view__badge api-view__badge--handler">Handler</span>
            <span className="api-offers__name">{`${ApiOffersModel.moduleParts(h.module).name}.${h.handler.name}`}</span>
            <span className="api-offers__about">{h.handler.description}</span>
            <Link className="api-offers__install"
                  data-test-id={`palette-offer-install-${h.handler.name}`}
                  href={ApiOffersModel.installHref(h.module, h.handler.name, 'handler')}>Install</Link>
          </li>
        ))}
        {atAddresses.map((a) => (
          <li key={`${a.module}/a/${a.action.name}`}
              className="api-offers__item">
            <span className="api-view__badge api-view__badge--handler">Action</span>
            <span className="api-offers__name">{`${ApiOffersModel.moduleParts(a.module).name}.${a.action.name}`}</span>
            <span className="api-offers__about">{a.action.description}</span>
            <Link className="api-offers__install"
                  data-test-id={`palette-offer-install-${a.action.name}`}
                  href={ApiOffersModel.installHref(a.module, a.action.name, 'action')}>Install</Link>
          </li>
        ))}
        {tools.map((t) => (
          <li key={`${t.module}/t/${t.action.name}`}
              className="api-offers__item">
            <span className="api-view__badge api-view__badge--mcp">Tool</span>
            <span className="api-offers__name">{t.action.tool ?? t.action.name}</span>
            <span className="api-offers__about">{t.action.description}</span>
            <span />
          </li>
        ))}
      </ul>
    </section>
  );
}
