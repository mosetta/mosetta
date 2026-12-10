// Editing and deleting an existing API address.
import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import type { IContentMutationTarget, ILoadedDraft, IPageDoc } from '@mosetta/content';
import { Errors } from '@mosetta/core';
import { ApiOffersModel, useContentCall } from './apiClient';
import type { IAddressListed, ICatalogCtx, IOffered, TAddressSettings } from './apiClient';
import { AddressSettings, CopyField } from './apiSettingsForm';
import {
  createPageDraftToken,
  deletePageToken,
  loadPageDraftToken,
  loadPageToken,
  publishPageToken,
  savePageDraftToken,
} from './contentCommon';

export interface IAddressProps {
  readonly listed: IAddressListed;
  readonly offers: readonly IOffered[];
  readonly catalog: ICatalogCtx;
  readonly onChanged: () => void;
  readonly onDeleted: () => void;
}

function AddressActionBar({ route, isAction, changed, busy, deleting, onPublish, onAskDelete, onCancelDelete, onConfirmDelete }: {
  route: string | null;
  isAction: boolean;
  changed: boolean;
  busy: boolean;
  deleting: boolean;
  onPublish: () => void;
  onAskDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
}): ReactElement {
  return (
    <div className="api-view__actions">
      <button type="button"
              className="api-view__button api-view__button--main"
              data-test-id="api-address-publish"
              disabled={!changed || busy}
              hidden={isAction}
              onClick={onPublish}>{busy ? 'Publishing…' : 'Publish the settings'}</button>
      {deleting ? (
        <>
          <span className="api-view__hint">{`Delete ${route}? Whoever calls it gets “gone”.`}</span>
          <button type="button"
                  className="api-view__button api-view__button--danger"
                  data-test-id="api-address-delete-confirm"
                  disabled={busy}
                  onClick={onConfirmDelete}>Delete</button>
          <button type="button"
                  className="api-view__button"
                  onClick={onCancelDelete}>Keep it</button>
        </>
      ) : (
        <button type="button"
                className="api-view__button"
                data-test-id="api-address-delete"
                disabled={busy}
                onClick={onAskDelete}>Delete…</button>
      )}
    </div>
  );
}

function describeAddress(doc: IPageDoc, offers: readonly IOffered[]): {
  readonly offered: IOffered | null;
  readonly palette: string;
  readonly named: string;
  readonly called: string;
  readonly isAction: boolean;
  readonly lead: string;
} {
  const offered = ApiOffersModel.offeredFor(doc, offers);
  const parts = ApiOffersModel.moduleParts(doc.reference);
  const isAction = doc.endpoint?.kind === 'action';
  const named = isAction ? doc.endpoint.action : doc.endpoint?.handler ?? '';
  const called = offered?.title ?? `${parts.name}.${named}`;
  const detail = offered?.description ? ` — ${offered.description}` : '';
  const suffix = isAction ? '. The request\'s JSON body is its input (a GET\'s query too), its answer JSON' : '';
  const lead = `Answered by ${isAction ? 'the action ' : ''}${called} of the palette ${parts.palette}${detail}${suffix}.`;
  return { offered, palette: parts.palette, named, called, isAction, lead };
}

function useLoadedAddress(listed: IAddressListed): {
  readonly doc: IPageDoc | null;
  readonly settings: TAddressSettings | null;
  readonly setSettings: (next: TAddressSettings) => void;
  readonly failed: string | null;
} {
  const call = useContentCall();
  const [doc, setDoc] = useState<IPageDoc | null>(null);
  const [settings, setSettings] = useState<TAddressSettings | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setDoc(null);
    setSettings(null);
    call<{ page: { doc: IPageDoc } }>(loadPageToken.actionName, { name: listed.name })
      .then(({ page }) => {
        if (!live) return;
        setDoc(page.doc);
        setSettings(page.doc.settings ?? {});
      })
      .catch((caught: unknown) => live && setFailed(Errors.toError(caught).message));
    return () => {
      live = false;
    };
  }, [listed.name, listed.live]);
  return { doc, settings, setSettings, failed };
}

export function Address({ listed, offers, catalog, onChanged, onDeleted }: IAddressProps): ReactElement {
  const call = useContentCall();
  const { doc, settings, setSettings, failed } = useLoadedAddress(listed);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const publish = async (): Promise<void> => {
    if (!settings) return;
    setBusy(true);
    setProblem(null);
    try {
      const { draftId, target } = await call<{ draftId: string; target: IContentMutationTarget }>(createPageDraftToken.actionName, { name: listed.name, target: listed.target });
      const { draft } = await call<{ draft: ILoadedDraft<IPageDoc> }>(loadPageDraftToken.actionName, { name: listed.name, draftId });
      await call(savePageDraftToken.actionName, { name: listed.name, target, draftId, page: { ...draft.doc, seq: (draft.doc.seq ?? 1) + 1, settings } });
      await call(publishPageToken.actionName, { name: listed.name, target, draftId, title: 'Settings changed in the API' });
      onChanged();
    } catch (caught) {
      setProblem(Errors.toError(caught).message);
    }
    setBusy(false);
  };

  const remove = async (): Promise<void> => {
    setBusy(true);
    try {
      await call(deletePageToken.actionName, { name: listed.name, target: listed.target });
      onDeleted();
    } catch (caught) {
      setProblem(Errors.toError(caught).message);
      setBusy(false);
    }
  };

  if (failed) return <section className="api-view__pane"><p className="api-view__problem">{failed}</p></section>;
  if (!doc || !settings) return <section className="api-view__pane api-view__pane--note">Reading the address…</section>;
  const info = describeAddress(doc, offers);
  const url = typeof window === 'undefined' || !listed.route ? '' : `${window.location.origin}${listed.route}`;
  const changed = JSON.stringify(settings) !== JSON.stringify(doc.settings ?? {});
  return (
    <section className={`api-view__pane${busy ? ' api-view__pane--busy' : ''}`}
             data-test-id="api-address"
             data-address={listed.name}
             aria-busy={busy}>
      <div className="api-view__head">
        <h2 className="api-view__title">{listed.route}</h2>
        <span className="api-view__badge api-view__badge--handler">{info.called}</span>
        <span className="api-view__status">{listed.live ? `Live\u00A0· revision ${listed.live}` : 'Not published'}</span>
      </div>
      {url ? <CopyField value={url}
                        testId="api-address-url" /> : null}
      <p className="api-view__lead">{info.lead}</p>
      {info.offered ? (
        <AddressSettings key={`${listed.name}@${listed.live ?? 0}`}
                         offered={info.offered}
                         url={url || null}
                         value={settings}
                         onChange={setSettings}
                         disabled={busy}
                         catalog={catalog} />
      ) : <p className="api-view__hint">{`The palette ${info.palette} has no ${info.named} now (disconnected or changed) — the address answers nothing.`}</p>}
      {problem ? <p className="api-view__problem"
                    role="alert">{problem}</p> : null}
      <AddressActionBar route={listed.route}
                        isAction={info.isAction}
                        changed={changed}
                        busy={busy}
                        deleting={deleting}
                        onPublish={() => void publish()}
                        onAskDelete={() => setDeleting(true)}
                        onCancelDelete={() => setDeleting(false)}
                        onConfirmDelete={() => void remove()} />
    </section>
  );
}
