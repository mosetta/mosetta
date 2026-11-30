import { useCallback, useEffect, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { useHostCapability } from '../workbench/projectInfo';

interface IExternalTileHostItem {
  readonly id: string;
  readonly url: string;
  readonly label: string | null;
  readonly allowServerActions: boolean;
  readonly enabled: boolean;
}

interface IExternalTileHostsResponse {
  readonly hosts: readonly IExternalTileHostItem[];
  readonly owner: boolean;
  readonly error?: { readonly message?: string };
}

async function sendExternalHostRequest(
  endpoint: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  payload: Record<string, unknown>,
): Promise<{ readonly hosts?: readonly IExternalTileHostItem[]; readonly error?: string }> {
  try {
    const res = await fetch(endpoint, {
      method,
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => null)) as IExternalTileHostsResponse | null;
    if (!res.ok) return { error: body?.error?.message ?? `The platform answered ${res.status}` };
    return { hosts: body?.hosts ?? [] };
  } catch {
    // fallback: surface network failures inline
    return { error: 'Could not reach the platform' };
  }
}

interface IExternalHostRowProps {
  readonly host: IExternalTileHostItem;
  readonly owner: boolean;
  readonly busy: boolean;
  readonly onToggleEnabled: (host: IExternalTileHostItem) => void;
  readonly onToggleServer: (host: IExternalTileHostItem) => void;
  readonly onRemove: (host: IExternalTileHostItem) => void;
}

function ExternalHostRow(props: IExternalHostRowProps): ReactElement {
  const { host, owner, busy, onToggleEnabled, onToggleServer, onRemove } = props;
  return (
    <li className="wb-card"
        data-test-id="external-tile-host-item"
        data-host-id={host.id}>
      <div className="wb-card__top">
        <span className="wb-card__title">{host.label || host.url}</span>
        <span className="wb-pill">{host.allowServerActions ? 'Client + Server' : 'Client only'}</span>
      </div>
      <p className="wb-card__lead">{host.url}</p>
      {owner ? (
        <div className="wb-card__foot">
          <label>
            <input type="checkbox"
                   checked={host.enabled}
                   disabled={busy}
                   onChange={() => onToggleEnabled(host)} />
            {' Enabled'}
          </label>
          <label>
            <input type="checkbox"
                   checked={host.allowServerActions}
                   disabled={busy}
                   onChange={() => onToggleServer(host)} />
            {' Allow server actions'}
          </label>
          <button type="button"
                  className="wb-button"
                  disabled={busy}
                  onClick={() => onRemove(host)}>
            Remove
          </button>
        </div>
      ) : null}
    </li>
  );
}

interface IExternalHostAddFormProps {
  readonly busy: boolean;
  readonly onAdd: (url: string, label: string | null, allowServerActions: boolean) => void;
}

function ExternalHostAddForm({ busy, onAdd }: IExternalHostAddFormProps): ReactElement {
  const [url, setUrl] = useState('');
  const [label, setLabel] = useState('');
  const [allowServerActions, setAllowServerActions] = useState(false);
  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    onAdd(url, label.trim() || null, allowServerActions);
  };
  return (
    <form onSubmit={onSubmit}
          data-test-id="external-tile-host-form">
      <input type="url"
             required
             placeholder="https://cdn.example.com/my-ui-kit/"
             value={url}
             disabled={busy}
             onChange={(e) => setUrl(e.target.value)} />
      <input type="text"
             placeholder="Label (optional)"
             value={label}
             disabled={busy}
             onChange={(e) => setLabel(e.target.value)} />
      <label>
        <input type="checkbox"
               checked={allowServerActions}
               disabled={busy}
               onChange={(e) => setAllowServerActions(e.target.checked)} />
        {' Allow server actions from this URL'}
      </label>
      <button type="submit"
              className="wb-button"
              disabled={busy || !url.trim()}>
        {busy ? 'Connecting…' : 'Connect URL'}
      </button>
    </form>
  );
}

/** Manages external public HTTPS tile host URLs attached to the current site. */
export function ExternalTileHostsSection(): ReactElement | null {
  const palettesPath = useHostCapability('palettes');
  const endpoint = palettesPath ? `${palettesPath}/external` : null;
  const [hosts, setHosts] = useState<readonly IExternalTileHostItem[]>([]);
  const [owner, setOwner] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!endpoint) return undefined;
    let alive = true;
    fetch(endpoint, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as IExternalTileHostsResponse | null;
        if (alive && res.ok && body && Array.isArray(body.hosts)) {
          setHosts(body.hosts);
          setOwner(body.owner === true);
          setLoaded(true);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [endpoint]);

  const mutate = useCallback(async (method: 'POST' | 'PATCH' | 'DELETE', payload: Record<string, unknown>, reload: boolean) => {
    if (!endpoint) return;
    setBusy(true);
    setError(null);
    const result = await sendExternalHostRequest(endpoint, method, payload);
    setBusy(false);
    if (result.error) {
      setError(result.error);
      return;
    }
    if (result.hosts) setHosts(result.hosts);
    if (reload) window.location.reload();
  }, [endpoint]);

  if (!endpoint || !loaded || (!owner && hosts.length === 0)) return null;

  return (
    <section className="wb-section"
             data-test-id="external-tile-hosts">
      <h2 className="wb-section__title">External tile host URLs</h2>
      <p className="wb-section__lead">
        Connect any public HTTPS tile palette serving modules.json. External URLs run client-only by default unless server actions are explicitly enabled.
      </p>
      {hosts.length > 0 ? (
        <ul className="wb-cards">
          {hosts.map((host) => (
            <ExternalHostRow key={host.id}
                             host={host}
                             owner={owner}
                             busy={busy}
                             onToggleEnabled={(h) => void mutate('PATCH', { id: h.id, enabled: !h.enabled }, true)}
                             onToggleServer={(h) => void mutate('PATCH', { id: h.id, allowServerActions: !h.allowServerActions }, true)}
                             onRemove={(h) => void mutate('DELETE', { id: h.id }, true)} />
          ))}
        </ul>
      ) : null}
      {owner ? <ExternalHostAddForm busy={busy}
                                    onAdd={(u, l, allow) => void mutate('POST', { url: u, label: l, allowServerActions: allow }, true)} /> : null}
      {error ? <p className="wb-problem"
                  data-test-id="external-tile-host-error">{error}</p> : null}
    </section>
  );
}
