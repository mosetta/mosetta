/** @ui-case workbench.distributions.capability-settings — Owners review grants, see actions affected by revocation, and save the new policy */
import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { useComponent } from '@mosetta/react';
import { tileScopeClass } from '@mosetta/react/internal';
import type { TActionCapability } from '@mosetta/server-action/core';
import { ConfirmDialog } from '@mosetta/ui';
import '@mosetta/ui/dialog.css';
import { announceExtensionChange } from '../workbench/extensionChanges';
import { useHostCapability } from '../workbench/projectInfo';
import { NativePaletteContent } from './nativePaletteContent';
import { PaletteCapabilityFields } from './paletteCapabilitiesFields';
import { consentSelection, paletteCapabilityPath, paletteRequest, savePaletteCapabilities } from './paletteConsentClient';
import type { IExternalTileHostItem, IPaletteCapabilitySnapshot, TPaletteReply } from './paletteConsentClient';
import './paletteConsent.css';

interface IPaletteSettingsProps {
  readonly palettes: string;
  readonly path: string;
  readonly initial: IPaletteCapabilitySnapshot;
}

function choicesOf(snapshot: IPaletteCapabilitySnapshot): Set<TActionCapability> {
  return snapshot.owner ? consentSelection(snapshot)
    : new Set(snapshot.capabilities.filter((offer) => offer.granted).map((offer) => offer.name));
}

function useCapabilitySettings({ palettes, path, initial }: IPaletteSettingsProps) {
  const [snapshot, setSnapshot] = useState(initial);
  const [selected, setSelected] = useState(() => choicesOf(initial));
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const changed = snapshot.capabilities.some((offer) => offer.granted !== selected.has(offer.name));
  const canSave = changed || snapshot.reviewedVersion !== snapshot.version;

  const save = async (): Promise<IPaletteCapabilitySnapshot | null> => {
    const reply = await savePaletteCapabilities(path, snapshot, selected);
    if (!reply.ok) {
      setError(reply.message);
      if (reply.status === 409) {
        const fresh = await paletteRequest<IPaletteCapabilitySnapshot>(path, 'GET');
        if (fresh.ok) {
          setSnapshot(fresh.value);
          setSelected(choicesOf(fresh.value));
        }
      }
      return null;
    }
    setSnapshot(reply.value);
    const outbound = reply.value.capabilities.find((cap) => cap.name === 'host.outbound' && cap.required);
    if (outbound && !outbound.granted) {
      announceExtensionChange({ kind: 'palette', palette: reply.value.palette, enabled: false });
    }
    setSelected(new Set(reply.value.capabilities.filter((offer) => offer.granted).map((offer) => offer.name)));
    return reply.value;
  };

  const apply = async (serverMode?: boolean): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const current = serverMode === undefined || (serverMode && (canSave || snapshot.revision === 0))
        ? await save()
        : snapshot;
      if (!current) return;
      if (serverMode === undefined || !current.external) {
        setNote('Capabilities saved.');
        return;
      }
      const reply = await paletteRequest<{ host: IExternalTileHostItem }>(`${palettes}/external`, 'PATCH', { body: {
        id: current.external.id,
        allowServerActions: serverMode,
      } });
      if (!reply.ok) {
        setError(reply.message);
        return;
      }
      setSnapshot({ ...current, external: reply.value.host });
      setAsking(false);
      setNote(serverMode ? 'Server actions enabled.' : 'Server actions disabled.');
    } finally {
      setBusy(false);
    }
  };

  const ask = (): void => {
    setError(null);
    setAsking(true);
  };

  const toggle = (name: TActionCapability, checked: boolean): void => {
    setNote(null);
    setSelected((previous) => {
      const next = new Set(previous);
      if (checked) next.add(name);
      else next.delete(name);
      return next;
    });
  };

  return { snapshot, selected, busy, asking, error, note, canSave, apply, toggle, ask, cancel: () => setAsking(false) };
}

function CapabilitySettingsControls({ model }: { readonly model: ReturnType<typeof useCapabilitySettings> }): ReactElement | null {
  const self = useComponent().reference;
  const { snapshot, busy, asking, error, canSave, apply } = model;
  const server = snapshot.external;
  if (!snapshot.owner) return null;
  return (
    <>
      <div className={`wb-form-footer${busy ? ' wb-busy' : ''}`}>
        {server?.enabled ? (
          <button type="button"
                  className={server.allowServerActions ? 'wb-button wb-button--danger-muted' : 'wb-button'}
                  data-test-id="palette-capability-server-mode"
                  disabled={busy}
                  onClick={model.ask}>{server.allowServerActions ? 'Disable server actions' : 'Approve server actions'}</button>
        ) : null}
        <button type="button"
                className="wb-button wb-button--main wb-form-footer__primary"
                data-test-id="palette-capability-save"
                disabled={busy || !canSave}
                onClick={() => void apply()}>Save capabilities</button>
      </div>
      {asking && server ? (
        <ConfirmDialog open
                       scopeClassName={tileScopeClass(self)}
                       testId="palette-capability-server-modal"
                       confirmTestId="palette-capability-server-confirm"
                       title={server.allowServerActions ? 'Disable server actions?' : 'Approve server actions?'}
                       description={server.allowServerActions
                         ? 'Server actions from this palette become unavailable on the site.'
                         : 'Server code from this release will run with the capabilities you have selected.'}
                       confirmLabel={server.allowServerActions ? 'Disable' : 'Approve'}
                       tone={server.allowServerActions ? 'danger' : 'primary'}
                       busy={busy}
                       error={error}
                       onCancel={model.cancel}
                       onConfirm={() => void apply(!server.allowServerActions)} />
      ) : null}
    </>
  );
}

function EditPaletteCapabilitySettings(props: IPaletteSettingsProps): ReactElement {
  const model = useCapabilitySettings(props);
  const { snapshot, selected, busy, asking, error, note, toggle } = model;
  const server = snapshot.external;
  return (
    <section className="wb-panel palette-consent"
             data-test-id="palette-capability-settings"
             aria-busy={busy || undefined}
             data-frozen={busy || undefined}>
      <h2 className="wb-panel__title">Server capabilities</h2>
      {server ? <p className="wb-panel__lead">{server.allowServerActions ? 'Server actions are enabled.' : 'This palette runs in client-only mode.'}</p> : null}
      {!snapshot.owner ? <p className="wb-panel__lead">A project owner manages these grants.</p> : null}
      <PaletteCapabilityFields offers={snapshot.capabilities}
                               actions={snapshot.actions}
                               selected={selected}
                               disabled={busy || !snapshot.owner}
                               onToggle={toggle} />
      {error && !asking ? <p className="wb-problem"
                             role="alert"
                             data-test-id="palette-capability-error">{error}</p> : null}
      {note || busy ? <p className="wb-panel__lead"
                         role="status">{busy ? 'Saving changes…' : note}</p> : null}
      <CapabilitySettingsControls model={model} />
    </section>
  );
}

export function PaletteCapabilitySettings({ palette, version }: { readonly palette: string; readonly version: string }): ReactElement | null {
  const palettes = useHostCapability('palettes');
  const path = palettes ? paletteCapabilityPath(palettes, { palette, version }) : null;
  const [loaded, setLoaded] = useState<TPaletteReply<IPaletteCapabilitySnapshot> | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (!path) return undefined;
    const request = new AbortController();
    setLoaded(null);
    void paletteRequest<IPaletteCapabilitySnapshot>(path, 'GET', { signal: request.signal }).then((reply) => {
      if (!request.signal.aborted) setLoaded(reply);
    });
    return () => request.abort();
  }, [path, retry]);

  if (!palettes || !path || !loaded) return null;
  if (!loaded.ok) {
    if ([404, 501].includes(loaded.status)) return null;
    return (
      <section className="wb-panel palette-consent"
               aria-label="Server capabilities">
        <p className="wb-problem"
           role="alert">{loaded.message}</p>
        <div className="wb-actions">
          <button type="button"
                  className="wb-button"
                  onClick={() => setRetry((count) => count + 1)}>Retry</button>
        </div>
      </section>
    );
  }
  const settings = loaded.value;
  return (
    <>
      {settings.external || settings.actions.length ? (
        <EditPaletteCapabilitySettings palettes={palettes}
                                       path={path}
                                       initial={settings} />
      ) : null}
      {settings.external ? null : <NativePaletteContent palette={palette}
                                                        version={version} />}
    </>
  );
}
