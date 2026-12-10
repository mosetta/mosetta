// Creating a new API address: handler/action picker, route validation, and publish flow.
import { useState } from 'react';
import type { ReactElement } from 'react';
import type { IContentMutationTarget, IPageDoc } from '@mosetta/content';
import { Errors } from '@mosetta/core';
import { useSelectedScope } from '../workbench/selectedScope';
import { ApiOffersModel, useContentCall } from './apiClient';
import type { ICatalogCtx, IOffered, TAddressSettings } from './apiClient';
import { AddressSettings } from './apiSettingsForm';
import { createPageToken, publishPageToken } from './contentCommon';

export interface IInstallTarget {
  readonly module: string;
  readonly name: string;
  readonly as: 'handler' | 'action';
}

export interface INewAddressProps {
  readonly offers: readonly IOffered[];
  readonly catalog: ICatalogCtx;
  readonly taken: ReadonlySet<string>;
  readonly install: IInstallTarget | null;
  readonly onCreated: (name: string) => void;
  readonly onCancel: () => void;
}

function HandlerKindPicker({ shown, chosenKey, busy, onSelect }: {
  shown: readonly IOffered[];
  chosenKey: string;
  busy: boolean;
  onSelect: (offer: IOffered) => void;
}): ReactElement {
  return (
    <fieldset className="api-view__kinds"
              disabled={busy}>
      {shown.map((o) => {
        const parts = ApiOffersModel.moduleParts(o.module);
        const key = ApiOffersModel.keyOf(o);
        return (
          <label key={key}
                 className={`api-view__kind${key === chosenKey ? ' api-view__kind--on' : ''}`}>
            <input type="radio"
                   name="api-handler"
                   data-test-id={`api-new-${o.kind}-${parts.palette}-${parts.name}-${o.name}`}
                   checked={key === chosenKey}
                   onChange={() => onSelect(o)} />
            <span className="api-view__kind-name">{o.title}</span>
            <span className="api-view__kind-about">{o.description || 'It says nothing of itself'}</span>
            <span className="api-view__kind-palette">{`${parts.palette}\u00A0· ${o.kind} ${parts.name}.${o.name}`}</span>
          </label>
        );
      })}
    </fieldset>
  );
}

function buildAddressDoc(options: { readonly name: string; readonly route: string; readonly chosen: IOffered; readonly settings: TAddressSettings }): IPageDoc {
  const { name, route, chosen, settings } = options;
  if (chosen.kind === 'action') {
    return { id: name, reference: chosen.module, pattern: route, endpoint: { kind: 'action', action: chosen.name }, children: [] };
  }
  return { id: name, reference: chosen.module, pattern: route, endpoint: { kind: 'handler', handler: chosen.name }, settings, children: [] };
}

function NewAddressRouteField({ route, placeholder, issue, busy, onChange }: {
  route: string;
  placeholder: string;
  issue: string | null;
  busy: boolean;
  onChange: (value: string) => void;
}): ReactElement {
  return (
    <label className="api-view__field">
      <span className="api-view__label">Route</span>
      <input className="api-view__input"
             data-test-id="api-new-route"
             value={route}
             placeholder={placeholder}
             disabled={busy}
             onChange={(e) => onChange(e.target.value.trim())} />
      {route && issue ? <span className="api-view__hint api-view__hint--bad">{issue}</span> : null}
    </label>
  );
}

function useNewAddressState(offers: readonly IOffered[], install: IInstallTarget | null): {
  readonly shown: readonly IOffered[];
  readonly hidden: number;
  readonly everyAction: boolean;
  readonly setEveryAction: (value: boolean) => void;
  readonly chosenKey: string;
  readonly chosen: IOffered | null;
  readonly route: string;
  readonly setRoute: (value: string) => void;
  readonly settings: TAddressSettings;
  readonly setSettings: (value: TAddressSettings) => void;
  readonly selectOffer: (offer: IOffered) => void;
} {
  const asked = install ? offers.find((o) => o.kind === install.as && o.module === install.module && o.name === install.name) : undefined;
  const [everyAction, setEveryAction] = useState(Boolean(asked && !asked.offered));
  const shown = offers.filter((o) => o.offered || everyAction);
  const hidden = offers.length - offers.filter((o) => o.offered).length;
  const first = asked ?? shown[0];
  const [chosenKey, setChosenKey] = useState(first ? ApiOffersModel.keyOf(first) : '');
  const chosen = offers.find((o) => ApiOffersModel.keyOf(o) === chosenKey) ?? null;
  const [route, setRoute] = useState(first?.route ?? '');
  const [settings, setSettings] = useState<TAddressSettings>({});
  const selectOffer = (offer: IOffered): void => {
    setChosenKey(ApiOffersModel.keyOf(offer));
    setSettings({});
    if (offer.route && !route) setRoute(offer.route);
  };
  return { shown, hidden, everyAction, setEveryAction, chosenKey, chosen, route, setRoute, settings, setSettings, selectOffer };
}

export function NewAddress({ offers, catalog, taken, install, onCreated, onCancel }: INewAddressProps): ReactElement {
  const scopeId = useSelectedScope();
  const call = useContentCall();
  const form = useNewAddressState(offers, install);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const routeIssue = form.route ? ApiOffersModel.routeProblem(form.route) : 'Name the route';

  const create = async (): Promise<void> => {
    if (!form.chosen) return;
    setBusy(true);
    setProblem(null);
    const name = ApiOffersModel.addressNameOf(form.route, taken);
    const page = buildAddressDoc({ name, route: form.route, chosen: form.chosen, settings: form.settings });
    try {
      const { draftId, target } = await call<{ draftId: string; target: IContentMutationTarget }>(createPageToken.actionName, { scopeId, name, page });
      await call(publishPageToken.actionName, { name, target, draftId, title: 'Created in the API' });
      onCreated(name);
    } catch (caught) {
      setProblem(Errors.toError(caught).message);
      setBusy(false);
    }
  };

  if (!offers.length) {
    return <section className="api-view__pane api-view__pane--note">None of the site's palettes has server code yet.</section>;
  }
  const previewUrl = form.route && !routeIssue && typeof window !== 'undefined' ? `${window.location.origin}${form.route}` : null;
  return (
    <section className={`api-view__pane${busy ? ' api-view__pane--busy' : ''}`}
             data-test-id="api-new"
             aria-busy={busy}>
      <h2 className="api-view__title">A new address</h2>
      <HandlerKindPicker shown={form.shown}
                         chosenKey={form.chosenKey}
                         busy={busy}
                         onSelect={form.selectOffer} />
      {form.hidden ? (
        <label className="api-view__check">
          <input type="checkbox"
                 data-test-id="api-new-every-action"
                 checked={form.everyAction}
                 onChange={(e) => form.setEveryAction(e.target.checked)} />
          <span>{`Show every action of the site's palettes (${form.hidden} more) — any of them answers at an address as its blocks call it`}</span>
        </label>
      ) : null}
      <NewAddressRouteField route={form.route}
                            placeholder={form.chosen?.route ?? '/hooks/payments'}
                            issue={routeIssue}
                            busy={busy}
                            onChange={form.setRoute} />
      {form.chosen ? (
        <AddressSettings key={form.chosenKey}
                         offered={form.chosen}
                         url={previewUrl}
                         value={form.settings}
                         onChange={form.setSettings}
                         disabled={busy}
                         catalog={catalog} />
      ) : null}
      {problem ? <p className="api-view__problem"
                    role="alert">{problem}</p> : null}
      <div className="api-view__actions">
        <button type="button"
                className="api-view__button api-view__button--main"
                data-test-id="api-new-create"
                disabled={!form.chosen || Boolean(routeIssue) || busy}
                onClick={() => void create()}>{busy ? 'Publishing…' : 'Create and publish'}</button>
        <button type="button"
                className="api-view__button"
                disabled={busy}
                onClick={onCancel}>Cancel</button>
      </div>
    </section>
  );
}
