// Adding a palette served by another site: publisher lookup, offer cards, and consent flow.
import { useState } from 'react';
import type { ReactElement } from 'react';
import { Errors } from '@mosetta/core';
import { useWorkbenchNavigate } from './apiClient';
import { paletteServerClient, PaletteServerModel, useAsked } from './paletteServerClient';
import type { IListedModule, IPaletteOffer, IPaletteServers, ITakenPalette } from './paletteServerClient';
import { Facts, GrantWords, RoleChips } from './paletteServerViews';

function Consent({ publisher, offer, taken, path, mayChange, modules, onCancel }: {
  publisher: string;
  offer: IPaletteOffer;
  taken: ITakenPalette | null;
  path: string;
  mayChange: boolean;
  modules: readonly IListedModule[] | null;
  onCancel: () => void;
}): ReactElement {
  const go = useWorkbenchNavigate();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const add = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      await paletteServerClient.connect(path, { publisher, brand: offer.brand, version: offer.version, grant: offer.grant });
      go(PaletteServerModel.paletteHref(offer.brand), true);
    } catch (caught) {
      setProblem(Errors.toError(caught).message);
      setBusy(false);
    }
  };
  const roles = PaletteServerModel.rolesOf(offer.workbench);
  return (
    <div className={busy ? 'wb-busy' : undefined}
         aria-busy={busy}
         data-test-id="services-consent"
         data-brand={offer.brand}>
      <section className="wb-panel">
        <h1 className="wb-page__heading">{`Add ${offer.title}?`}</h1>
        {offer.description ? <p className="wb-panel__lead">{offer.description}</p> : null}
        <Facts rows={[
          ['From', PaletteServerModel.hostOf(publisher)],
          ['Palette', offer.brand],
          ['Version', !taken ? offer.version
            : taken.version === offer.version ? `${offer.version} (added already — adding again replaces the connection)`
              : `${offer.version} (this site has ${taken.version} now — adding moves it)`],
        ]} />
      </section>
      <section className="wb-panel">
        <h2 className="wb-panel__title">What it gets</h2>
        <p className="wb-panel__lead">{`Its blocks join the site's palettes; in the workbench they work with the rights of the editor using them. Its server stays at ${PaletteServerModel.hostOf(publisher)} and works on this site as the person who uses it — never beyond what that person may do here, and only this:`}</p>
        <GrantWords grant={offer.grant}
                    modules={modules} />
      </section>
      {roles.length ? (
        <section className="wb-panel">
          <h2 className="wb-panel__title">In the workbench it becomes</h2>
          <ul className="services-grant">
            {roles.map((role) => (
              <li key={role}
                  className="services-grant__line">{PaletteServerModel.ROLE_WORDS[role]}</li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="wb-panel">
        {problem ? <p className="wb-problem"
                      role="alert">{problem}</p> : null}
        {mayChange ? (
          <div className="wb-actions">
            <button type="button"
                    className="wb-button wb-button--main"
                    data-test-id="services-connect"
                    onClick={() => void add()}>{busy ? 'Adding…' : `Add ${offer.title}`}</button>
            <button type="button"
                    className="wb-button"
                    onClick={onCancel}>Cancel</button>
          </div>
        ) : <p className="wb-note">Only the site's owner adds palettes from other sites.</p>}
      </section>
    </div>
  );
}

function PublisherOffersSection({ publisher, offered, failed, onChoose }: {
  publisher: string;
  offered: readonly IPaletteOffer[] | null;
  failed: string | null;
  onChoose: (brand: string) => void;
}): ReactElement {
  return (
    <section className="wb-section"
             data-test-id="services-offers">
      <h2 className="wb-section__title">{`What ${PaletteServerModel.hostOf(publisher)} offers`}</h2>
      {failed ? <p className="wb-problem">{failed}</p> : null}
      {!offered && !failed ? <p className="wb-note">Asking the site…</p> : null}
      {offered && !offered.length ? <p className="wb-note">It offers no palettes to other sites.</p> : null}
      {offered?.length ? (
        <ul className="wb-cards">
          {offered.map((offer) => (
            <li key={offer.brand}
                className="wb-card"
                data-test-id="services-offer"
                data-brand={offer.brand}>
              <div className="wb-card__top">
                <span className="wb-card__title">{offer.title}</span>
                <span className="wb-pill">{`v${offer.version}`}</span>
              </div>
              <p className="wb-card__lead">{offer.description ?? `The palette ${offer.brand}.`}</p>
              <RoleChips roles={offer.workbench} />
              <div className="wb-card__foot">
                <span className="wb-card__meta">{`${PaletteServerModel.permissionsLabel(offer.grant.length)} asked`}</span>
                <button type="button"
                        className="wb-button"
                        data-test-id="services-review"
                        onClick={() => onChoose(offer.brand)}>Review</button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** A publishing site's address, the palettes it offers, and the consent for the one chosen. */
export function AddPalette({ servers }: { servers: IPaletteServers }): ReactElement {
  const path = servers.path!;
  const listed = servers.listed!;
  const [typed, setTyped] = useState(() => PaletteServerModel.readQuery('publisher') ?? '');
  const [publisher, setPublisher] = useState<string | null>(() => PaletteServerModel.originOfTyped(PaletteServerModel.readQuery('publisher') ?? ''));
  const [brand, setBrand] = useState<string | null>(() => PaletteServerModel.readQuery('brand'));
  const offers = useAsked<{ publisher: string; offered: IPaletteOffer[] }>(publisher ? `${path}?publisher=${encodeURIComponent(publisher)}` : null);
  const look = (): void => {
    const origin = PaletteServerModel.originOfTyped(typed);
    setPublisher(origin);
    setBrand(null);
    PaletteServerModel.replaceQuery({ publisher: origin, brand: null });
  };
  const choose = (chosen: string | null): void => {
    setBrand(chosen);
    PaletteServerModel.replaceQuery({ brand: chosen });
  };
  const offered = offers.value?.publisher === publisher ? offers.value.offered : null;
  const chosen = offered && brand ? offered.find((o) => o.brand === brand) ?? null : null;

  if (publisher && chosen) {
    return (
      <Consent publisher={publisher}
               offer={chosen}
               taken={listed.services.find((s) => s.brand === chosen.brand) ?? null}
               path={path}
               mayChange={listed.mayChange}
               modules={servers.modules}
               onCancel={() => choose(null)} />
    );
  }
  const typedProblem = typed.trim() && !PaletteServerModel.originOfTyped(typed) ? 'An address of a site: assistant.example.com' : null;
  return (
    <div data-test-id="services-connect-page">
      <section className="wb-panel">
        <h1 className="wb-page__heading">Add a palette from another site</h1>
        <p className="wb-panel__lead">A site can offer its palettes to others: their blocks join this site's, their server stays at that site. Give its address to see what it offers — nothing is added before you agree to what it gets.</p>
        <form className="wb-actions"
              onSubmit={(e) => {
                e.preventDefault();
                look();
              }}>
          <input className="wb-input"
                 data-test-id="services-publisher"
                 aria-label="The publishing site's address"
                 placeholder="assistant.example.com"
                 value={typed}
                 onChange={(e) => setTyped(e.target.value)} />
          <button type="submit"
                  className="wb-button wb-button--main"
                  data-test-id="services-look"
                  disabled={!PaletteServerModel.originOfTyped(typed)}>See what it offers</button>
        </form>
        {typedProblem ? <p className="wb-note">{typedProblem}</p> : null}
      </section>
      {publisher ? (
        <PublisherOffersSection publisher={publisher}
                                offered={offered}
                                failed={offers.failed}
                                onChoose={(next) => choose(next)} />
      ) : null}
    </div>
  );
}
