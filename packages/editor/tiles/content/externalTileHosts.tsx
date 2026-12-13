import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { Link, useComponent } from '@mosetta/react';
import { tileScopeClass } from '@mosetta/react/internal';
import { ConfirmDialog } from '@mosetta/ui';
import '@mosetta/ui/dialog.css';
import { useHostCapability } from '../workbench/projectInfo';
import { paletteRequest } from './paletteConsentClient';
import type { IExternalTileHostItem, IExternalTileHostsResponse, TPaletteReply } from './paletteConsentClient';
import { PaletteServerModel } from './paletteServerClient';
import './paletteConsent.css';

export const EXTERNAL_CATALOG_PARAM = 'catalog';

function externalCatalogHref(params: Record<string, string> = {}): string {
  return `${PaletteServerModel.addPaletteHref()}?${new URLSearchParams({ [EXTERNAL_CATALOG_PARAM]: '1', ...params })}`;
}

function ExternalReleaseLinks({ host, owner }: { readonly host: IExternalTileHostItem; readonly owner: boolean }): ReactElement | null {
  if (!host.pin) return null;
  const { palette, version } = host.pin;
  return (
    <>
      {owner && host.enabled ? (
        <Link className="wb-button"
              data-test-id="external-tile-host-review-server"
              href={PaletteServerModel.paletteHref(palette)}>Review server access</Link>
      ) : null}
      {owner ? (
        <Link className="wb-button"
              data-test-id="external-tile-host-upgrade"
              href={externalCatalogHref({ upgrade: host.id, url: host.url, palette, version })}>Change release</Link>
      ) : null}
      {host.enabled ? (
        <Link className="wb-button"
              data-test-id="external-tile-host-review-managed"
              href={externalCatalogHref({ pagesFor: host.id })}>Review pages and prefabs</Link>
      ) : null}
    </>
  );
}

function ExternalHostRow({ host, manage, owner, busy, onToggle, onRemove }: {
  readonly host: IExternalTileHostItem;
  readonly manage: boolean;
  readonly owner: boolean;
  readonly busy: boolean;
  readonly onToggle: () => void;
  readonly onRemove: () => void;
}): ReactElement {
  return (
    <li className="wb-card"
        data-test-id="external-tile-host-item"
        data-host-id={host.id}>
      <div className="wb-card__top">
        <span className="wb-card__title">{host.label || host.pin?.palette || host.url}</span>
        <span className="wb-pill">
          {host.enabled ? host.allowServerActions ? 'Client and server' : 'Client only' : 'Disabled'}
        </span>
      </div>
      <p className="palette-consent__hint">{host.url}</p>
      {host.pin ? <p className="palette-consent__hint">{`${host.pin.palette}@${host.pin.version}`}</p> : null}
      {manage || host.pin ? (
        <div className="wb-actions">
          <ExternalReleaseLinks host={host}
                                owner={owner} />
          {manage ? (
            <>
              <button type="button"
                      className="wb-button"
                      data-test-id="external-tile-host-toggle"
                      disabled={busy}
                      onClick={onToggle}>{host.enabled ? 'Disable' : 'Enable'}</button>
              <button type="button"
                      className="wb-button wb-button--danger-muted"
                      data-test-id="external-tile-host-remove"
                      disabled={busy}
                      onClick={onRemove}>Remove</button>
            </>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

interface IExternalHostChange {
  readonly host: IExternalTileHostItem;
  readonly method: 'DELETE' | 'PATCH';
}

function ExternalHostsBody({ loaded, busy, onRetry, onChange }: {
  readonly loaded: TPaletteReply<IExternalTileHostsResponse> | null;
  readonly busy: boolean;
  readonly onRetry: () => void;
  readonly onChange: (change: IExternalHostChange) => void;
}): ReactElement | null {
  if (!loaded) return <p className="wb-note"
                         role="status">Reading external connections…</p>;
  if (!loaded.ok) {
    return (
      <div className="wb-actions">
        <p className="wb-problem"
           role="alert"
           data-test-id="external-tile-host-error">{loaded.message}</p>
        <button type="button"
                className="wb-button"
                onClick={onRetry}>Retry</button>
      </div>
    );
  }
  const { hosts, manage, owner } = loaded.value;
  if (!hosts.length) return null;
  return (
    <ul className={`wb-cards${busy ? ' wb-busy' : ''}`}>
      {hosts.map((host) => (
        <ExternalHostRow key={host.id}
                         host={host}
                         manage={manage}
                         owner={owner}
                         busy={busy}
                         onToggle={() => onChange({ host, method: 'PATCH' })}
                         onRemove={() => onChange({ host, method: 'DELETE' })} />
      ))}
    </ul>
  );
}

function useExternalHosts(endpoint: string | null) {
  const [loaded, setLoaded] = useState<TPaletteReply<IExternalTileHostsResponse> | null>(null);
  const [reload, setReload] = useState(0);
  const [asking, setAsking] = useState<IExternalHostChange | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!endpoint) return undefined;
    const request = new AbortController();
    setLoaded(null);
    void paletteRequest<IExternalTileHostsResponse>(endpoint, 'GET', { signal: request.signal }).then((result) => {
      if (!request.signal.aborted) setLoaded(result);
    });
    return () => request.abort();
  }, [endpoint, reload]);

  const mutate = async (change: IExternalHostChange): Promise<void> => {
    if (!endpoint || busy) return;
    setBusy(true);
    setError(null);
    const result = await paletteRequest<IExternalTileHostsResponse>(endpoint, change.method, { body: {
      id: change.host.id,
      ...(change.method === 'PATCH' ? { enabled: !change.host.enabled } : {}),
    } });
    if (result.ok) {
      window.location.reload();
      return;
    }
    setBusy(false);
    setError(result.message);
  };

  const onChange = (next: IExternalHostChange): void => {
    setError(null);
    if (next.method === 'DELETE' || next.host.enabled) setAsking(next);
    else void mutate(next);
  };
  return { loaded, busy, error, asking, mutate, cancel: () => setAsking(null), onChange, retry: () => setReload((count) => count + 1) };
}

function ExternalHostsView({ model }: { readonly model: ReturnType<typeof useExternalHosts> }): ReactElement {
  const self = useComponent().reference;
  const { loaded, busy, error, asking, mutate, onChange } = model;
  const access = loaded?.ok ? loaded.value : null;
  const title = asking?.method === 'DELETE' ? 'Remove this palette?' : 'Disable this palette?';
  return (
    <section className="wb-section palette-consent"
             data-test-id="external-tile-hosts"
             aria-busy={busy || !loaded}
             data-frozen={busy || undefined}>
      <div className={`wb-page__header${busy ? ' wb-busy' : ''}`}>
        <div>
          <h2 className="wb-section__title">External catalogs</h2>
          <p className="wb-section__lead">Connect a specific palette release from a public HTTPS tile catalog.</p>
        </div>
        {access?.manage ? (
          <Link className="wb-button"
                data-test-id="external-tile-host-connect"
                href={externalCatalogHref()}>Connect catalog</Link>
        ) : null}
      </div>
      {error && !asking ? <p className="wb-problem"
                             role="alert"
                             data-test-id="external-tile-host-error">{error}</p> : null}
      {busy ? <p className="wb-note"
                 role="status">Updating the catalog connection…</p> : null}
      <ExternalHostsBody loaded={loaded}
                         busy={busy}
                         onRetry={model.retry}
                         onChange={onChange} />
      {asking ? (
        <ConfirmDialog open
                       scopeClassName={tileScopeClass(self)}
                       testId="external-tile-host-change-modal"
                       confirmTestId="external-tile-host-change-confirm"
                       title={title}
                       description="Pages that use blocks from this catalog may stop rendering those blocks. Check existing uses before continuing."
                       confirmLabel={asking.method === 'DELETE' ? 'Remove' : 'Disable'}
                       busyLabel="Updating…"
                       tone="danger"
                       busy={busy}
                       error={error}
                       onCancel={model.cancel}
                       onConfirm={() => void mutate(asking)} />
      ) : null}
    </section>
  );
}

export function ExternalTileHostsSection(): ReactElement | null {
  const palettesPath = useHostCapability('palettes');
  const endpoint = palettesPath ? `${palettesPath}/external` : null;
  const model = useExternalHosts(endpoint);
  const { loaded } = model;
  if (!endpoint || (loaded && !loaded.ok && [404, 501].includes(loaded.status))) return null;
  const access = loaded?.ok ? loaded.value : null;
  if (access && !access.manage && !access.hosts.length) return null;
  return <ExternalHostsView model={model} />;
}
