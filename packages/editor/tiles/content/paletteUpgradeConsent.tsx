/** @ui-case workbench.distributions.upgrade-capability-consent — Upgrades request owner approval for new required capabilities */
import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import type { TActionCapability } from '@mosetta/server-action/core';
import { useHostCapability } from '../workbench/projectInfo';
import { PaletteCapabilityFields } from './paletteCapabilitiesFields';
import { consentSelection, paletteCapabilityPath, paletteRequest, savePaletteCapabilities } from './paletteConsentClient';
import type { IPaletteCapabilitySnapshot, TPaletteReply } from './paletteConsentClient';
import './paletteConsent.css';

interface IUpgradeCapabilityConsent {
  readonly snapshot: IPaletteCapabilitySnapshot | null;
  readonly selected: ReadonlySet<TActionCapability>;
  readonly saving: boolean;
  readonly waiting: boolean;
  readonly needsConsent: boolean;
  readonly error: string | null;
  readonly readError: string | null;
  toggle(name: TActionCapability, checked: boolean): void;
  approve(): Promise<void>;
  retry(): void;
}

export function useUpgradeCapabilityConsent(open: boolean, palette: string, version: string): IUpgradeCapabilityConsent {
  const palettes = useHostCapability('palettes');
  const path = open && palettes ? paletteCapabilityPath(palettes, { palette, version }) : null;
  const [loaded, setLoaded] = useState<{ path: string; reply: TPaletteReply<IPaletteCapabilitySnapshot> } | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<TActionCapability>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    setLoaded(null);
    setError(null);
    if (!path) return undefined;
    const request = new AbortController();
    void paletteRequest<IPaletteCapabilitySnapshot>(path, 'GET', { signal: request.signal }).then((reply) => {
      if (request.signal.aborted) return;
      setLoaded({ path, reply });
      if (reply.ok) {
        setSelected(reply.value.owner
          ? consentSelection(reply.value)
          : new Set(reply.value.capabilities.filter((offer) => offer.granted).map((offer) => offer.name)));
      }
    });
    return () => request.abort();
  }, [path, retry]);

  const reply = path && loaded?.path === path ? loaded.reply : null;
  const snapshot = reply?.ok ? reply.value : null;
  const readError = reply?.ok === false && ![404, 501].includes(reply.status) ? reply.message : null;
  const waiting = Boolean(path && !reply);
  const needsConsent = snapshot?.capabilities.some((offer) => offer.needsConsent) ?? false;

  const toggle = (name: TActionCapability, checked: boolean): void => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (checked) next.add(name);
      else next.delete(name);
      return next;
    });
  };

  const approve = async (): Promise<void> => {
    if (!path || !snapshot?.owner || saving) return;
    setSaving(true);
    setError(null);
    const result = await savePaletteCapabilities(path, snapshot, selected);
    setSaving(false);
    if (result.ok) setLoaded({ path, reply: result });
    else setError(result.message);
  };

  return {
    snapshot, selected, saving, waiting, needsConsent, error, readError, toggle, approve,
    retry: (): void => setRetry((count) => count + 1),
  };
}

export function UpgradeCapabilityReview({ consent, busy }: {
  readonly consent: IUpgradeCapabilityConsent;
  readonly busy: boolean;
}): ReactElement | null {
  if (consent.waiting) return <p className="wb-note"
                                 role="status">Checking required capabilities…</p>;
  if (consent.readError) {
    return (
      <div className="wb-actions">
        <p className="wb-problem"
           role="alert">{consent.readError}</p>
        <button type="button"
                className="wb-button"
                onClick={consent.retry}>Retry</button>
      </div>
    );
  }
  if (!consent.snapshot || !consent.needsConsent) return null;
  const { snapshot } = consent;
  return (
    <section className="wb-panel palette-consent"
             data-test-id="palette-upgrade-consent"
             aria-busy={consent.saving || undefined}>
      <h3 className="wb-panel__title">New required capabilities</h3>
      <p className="wb-panel__lead">
        {snapshot.owner
          ? 'Review the capabilities for this release before applying the upgrade. Actions that require a capability you decline will be unavailable.'
          : 'A project owner must review this release’s required capabilities before you can apply the upgrade.'}
      </p>
      <PaletteCapabilityFields offers={snapshot.capabilities}
                               actions={snapshot.actions}
                               selected={consent.selected}
                               disabled={busy || consent.saving || !snapshot.owner}
                               onToggle={consent.toggle} />
      {consent.error ? (
        <div className="wb-actions">
          <p className="wb-problem"
             role="alert">{consent.error}</p>
          <button type="button"
                  className="wb-button"
                  disabled={consent.saving}
                  onClick={consent.retry}>Reload policy</button>
        </div>
      ) : null}
      {snapshot.owner ? (
        <div className="wb-form-footer">
          <button type="button"
                  className="wb-button wb-button--main wb-form-footer__primary"
                  data-test-id="palette-upgrade-consent-save"
                  disabled={busy || consent.saving}
                  onClick={() => void consent.approve()}>{consent.saving ? 'Saving…' : 'Confirm capability choices'}</button>
        </div>
      ) : null}
    </section>
  );
}
