/** @ui-case workbench.distributions.external-catalog-install — Review a pinned release, choose managed content, and approve server actions separately */
import { useState } from 'react';
import type { ReactElement } from 'react';
import type { TActionCapability } from '@mosetta/server-action/core';
import { offeredCapabilities, PaletteCapabilityFields, paletteActionLabel } from './paletteCapabilitiesFields';
import { approveExternalPalette, paletteRequest } from './paletteConsentClient';
import type { IExternalTileHostItem, IPaletteReleaseOffers } from './paletteConsentClient';
import { choosePaletteContent, PaletteContentChoices, paletteContentChoiceOf } from './paletteContentChoices';
import { PaletteServerModel } from './paletteServerClient';
import './paletteConsent.css';

function ReleaseContents({ release }: { readonly release: IPaletteReleaseOffers }): ReactElement {
  return (
    <section className="wb-panel"
             data-test-id="external-release-contents">
      <h2 className="wb-panel__title">Release contents</h2>
      <details className="palette-consent__details"
               open>
        <summary>{`${release.tiles.length}\u00a0${release.tiles.length === 1 ? 'tile' : 'tiles'}`}</summary>
        {release.tiles.length ? (
          <ul className="palette-consent__items">
            {release.tiles.map((tile) => <li key={tile.id}>{tile.tile}</li>)}
          </ul>
        ) : null}
      </details>
      <details className="palette-consent__details"
               open>
        <summary>{`${release.actions.length}\u00a0server ${release.actions.length === 1 ? 'action' : 'actions'}`}</summary>
        {release.actions.length ? (
          <ul className="palette-consent__items">
            {release.actions.map((action) => (
              <li key={`${action.moduleId}/${action.name}`}>
                <strong>{paletteActionLabel(action)}</strong>
                {action.required.length ? <span>{`\u00a0· requires ${action.required.join(', ')}`}</span> : null}
                {action.optional.length ? <span>{`\u00a0· can use ${action.optional.join(', ')}`}</span> : null}
              </li>
            ))}
          </ul>
        ) : null}
      </details>
    </section>
  );
}

interface IReviewReleaseProps {
  readonly palettesPath: string;
  readonly release: IPaletteReleaseOffers;
  readonly owner: boolean;
  readonly publish: boolean;
  readonly upgradeId: string | null;
  readonly onBack: () => void;
}

function useReleaseReview({ palettesPath, release, owner, publish, upgradeId }: IReviewReleaseProps) {
  const offered = offeredCapabilities(release.actions);
  const [selected, setSelected] = useState(() => new Set(offered.map((cap) => cap.name)));
  const [choices, setChoices] = useState(() => choosePaletteContent(upgradeId ? [] : release.pages?.entries ?? [], publish));
  const [installed, setInstalled] = useState<IExternalTileHostItem | null>(null);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [completed, setCompleted] = useState(false);
  const selectedPages = paletteContentChoiceOf(choices);

  const install = async (): Promise<void> => {
    if (busy || !selectedPages) return;
    setBusy(true);
    setError(null);
    const reply = await paletteRequest<{ host: IExternalTileHostItem }>(`${palettesPath}/external`, 'POST', { body: {
      url: release.url,
      palette: release.palette,
      version: release.version,
      integrity: release.integrity,
      upgradeId: upgradeId ?? undefined,
      label: label.trim() || undefined,
      pages: !upgradeId && release.pages ? { digest: release.pages.digest, entries: selectedPages } : undefined,
    } });
    setBusy(false);
    if (reply.ok) setInstalled(reply.value.host);
    else setError(reply.message);
  };

  const approve = async (): Promise<void> => {
    if (!installed || !owner || busy) return;
    setBusy(true);
    setError(null);
    const reply = await approveExternalPalette(palettesPath, installed, selected);
    setBusy(false);
    if (reply.ok) setCompleted(true);
    else setError(reply.message);
  };

  const toggle = (name: TActionCapability, allowed: boolean): void => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (allowed) next.add(name);
      else next.delete(name);
      return next;
    });
  };

  return { installed, label, setLabel, completed, busy, error, offered, selected, toggle, approve, choices, setChoices, selectedPages, install };
}

function ReleaseHeading({ release, installed, completed, label, upgrade, busy, onLabel }: {
  readonly release: IPaletteReleaseOffers;
  readonly installed: boolean;
  readonly completed: boolean;
  readonly label: string;
  readonly upgrade: boolean;
  readonly busy: boolean;
  readonly onLabel: (value: string) => void;
}): ReactElement {
  return (
    <section className="wb-panel">
      <h1 className="wb-page__heading">{`${release.palette}@${release.version}`}</h1>
      <p className="wb-panel__lead palette-consent__url">{release.url}</p>
      <p className="palette-consent__hint palette-consent__url"
         data-test-id="external-tile-host-integrity">
        <code>{release.integrity}</code>
      </p>
      {installed ? (
        <p className="wb-panel__lead"
           role="status"
           data-test-id="external-tile-host-installed">
          {completed ? 'Palette connected. Server actions are enabled.' : 'Palette connected in client-only mode.'}
        </p>
      ) : upgrade ? (
        <p className="wb-panel__lead">This change updates managed pages and prefabs still linked to the palette. Server actions require approval for the new release.</p>
      ) : (
        <label className="palette-consent__field">
          <span>Connection label (optional)</span>
          <input className="wb-input"
                 data-test-id="external-tile-host-label"
                 value={label}
                 disabled={busy}
                 onChange={(event) => onLabel(event.target.value)} />
        </label>
      )}
    </section>
  );
}

function ReviewServer({ release, owner, installed, model }: {
  readonly release: IPaletteReleaseOffers;
  readonly owner: boolean;
  readonly installed: boolean;
  readonly model: ReturnType<typeof useReleaseReview>;
}): ReactElement {
  const { busy, offered, selected, toggle, approve } = model;
  return (
    <section className="wb-panel"
             data-test-id="external-tile-host-server-review">
      <h2 className="wb-panel__title">Server actions and capabilities</h2>
      <p className="wb-panel__lead">
        {owner && installed
          ? 'Allowing server actions runs code from this release on the site with the capabilities you select.'
          : 'The palette is connected in client-only mode first. A project owner can approve its server actions separately.'}
      </p>
      <PaletteCapabilityFields offers={offered}
                               actions={release.actions}
                               selected={selected}
                               disabled={!owner || busy}
                               onToggle={toggle} />
      {installed ? (
        <div className="wb-form-footer">
          <button type="button"
                  className="wb-button wb-button--main wb-form-footer__primary"
                  data-test-id="external-tile-host-approve-server"
                  disabled={busy}
                  onClick={() => void approve()}>Approve server actions</button>
        </div>
      ) : null}
    </section>
  );
}

function ReviewReleaseFooter({ release, upgradeId, onBack, model }: {
  readonly release: IPaletteReleaseOffers;
  readonly upgradeId: string | null;
  readonly onBack: () => void;
  readonly model: ReturnType<typeof useReleaseReview>;
}): ReactElement {
  const { installed, busy, selectedPages, install } = model;
  const home = PaletteServerModel.paletteHref(release.palette);
  const reviewPages = installed && release.pages?.entries.length
    ? `${PaletteServerModel.addPaletteHref()}?${new URLSearchParams({ catalog: '1', pagesFor: installed.id })}`
    : null;
  return (
    <div className="wb-form-footer">
      {installed ? (
        <>
          {reviewPages ? (
            <a className="wb-button"
               data-test-id="external-tile-host-review-managed"
               href={reviewPages}>Review pages and prefabs</a>
          ) : null}
          <a className="wb-button wb-form-footer__primary"
             data-test-id="external-tile-host-open-installed"
             href={home}>Open palette</a>
        </>
      ) : (
        <>
          <button type="button"
                  className="wb-button"
                  disabled={busy}
                  onClick={onBack}>Back to releases</button>
          <button type="button"
                  className="wb-button wb-button--main wb-form-footer__primary"
                  data-test-id="external-tile-host-install"
                  disabled={busy || !selectedPages}
                  onClick={() => void install()}>{upgradeId ? 'Upgrade palette' : 'Install client palette'}</button>
        </>
      )}
    </div>
  );
}

export function ReviewRelease(props: IReviewReleaseProps): ReactElement {
  const { release, owner, publish, upgradeId, onBack } = props;
  const model = useReleaseReview(props);
  const { installed, busy, completed, choices, setChoices, selectedPages, error } = model;
  return (
    <div className="palette-consent"
         aria-busy={busy || undefined}
         data-frozen={busy || undefined}
         data-test-id="external-tile-host-review">
      <div className={busy ? 'wb-busy' : undefined}>
        <ReleaseHeading release={release}
                        installed={Boolean(installed)}
                        completed={completed}
                        label={model.label}
                        upgrade={Boolean(upgradeId)}
                        busy={busy}
                        onLabel={model.setLabel} />
        {installed ? null : <ReleaseContents release={release} />}
        {!installed && choices.length ? (
          <PaletteContentChoices choices={choices}
                                 busy={busy}
                                 publish={publish}
                                 server={false}
                                 onChange={(index, patch) => setChoices((items) => items.map((item, i) => i === index ? { ...item, ...patch } : item))} />
        ) : null}
        {completed || (installed && (!owner || !release.actions.length)) ? null : (
          <ReviewServer release={release}
                        owner={owner}
                        installed={Boolean(installed)}
                        model={model} />
        )}
        {error ? <p className="wb-problem"
                    role="alert"
                    data-test-id="external-tile-host-error">{error}</p> : null}
        <ReviewReleaseFooter release={release}
                             upgradeId={upgradeId}
                             onBack={onBack}
                             model={model} />
        {!installed && !selectedPages ? (
          <p className="wb-note"
             role="status">Choose an unused name and route for each selected item, or skip it.</p>
        ) : null}
      </div>
      {busy ? <p className="wb-note"
                 role="status">Applying your choices…</p> : null}
    </div>
  );
}
