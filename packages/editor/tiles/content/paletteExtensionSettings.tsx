/** @ui-case workbench.distributions.extension-settings — Owners inspect a palette's UI slots and data extension points and toggle each on or off */
import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import type { TExtensionKind } from '@mosetta/core/internal';
import { announceExtensionChange } from '../workbench/extensionChanges';
import { useHostCapability } from '../workbench/projectInfo';
import { paletteExtensionsPath, paletteRequest } from './paletteConsentClient';
import type { IPaletteExtensionsSnapshot, TPaletteReply } from './paletteConsentClient';
import './paletteConsent.css';

interface IGroupedExtension {
  readonly kind: TExtensionKind;
  readonly name: string;
  readonly enabled: boolean;
  readonly sources: readonly string[];
  readonly hint: string;
}

function groupExtensions(snapshot: IPaletteExtensionsSnapshot): IGroupedExtension[] {
  const groups: IGroupedExtension[] = [];
  const slots = new Map<string, { enabled: boolean; tiles: string[] }>();
  for (const slot of snapshot.slots) {
    const entry = slots.get(slot.target) ?? { enabled: slot.enabled, tiles: [] };
    entry.tiles.push(slot.tile);
    slots.set(slot.target, entry);
  }
  for (const [target, entry] of slots) {
    groups.push({
      kind: 'slot',
      name: target,
      enabled: entry.enabled,
      sources: entry.tiles,
      hint: `Renders ${entry.tiles.join(', ')} inside the "${target}" slot.`,
    });
  }
  const points = new Map<string, { enabled: boolean; actions: string[]; description: string }>();
  for (const pt of snapshot.points) {
    const entry = points.get(pt.point) ?? { enabled: pt.enabled, actions: [], description: pt.description };
    entry.actions.push(pt.action);
    if (!entry.description && pt.description) entry.description = pt.description;
    points.set(pt.point, entry);
  }
  for (const [point, entry] of points) {
    groups.push({
      kind: 'point',
      name: point,
      enabled: entry.enabled,
      sources: entry.actions,
      hint: point === 'mosetta.mcp-tools'
        ? `Allow authorized MCP clients to use ${entry.actions.length}\u00A0${entry.actions.length === 1 ? 'tool' : 'tools'} from this palette.`
        : entry.description || `Answers "${point}" queries via ${entry.actions.join(', ')}.`,
    });
  }
  return groups;
}

function EditPaletteExtensions({ path, initial }: { readonly path: string; readonly initial: IPaletteExtensionsSnapshot }): ReactElement {
  const [snapshot, setSnapshot] = useState(initial);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const groups = groupExtensions(snapshot);
  const busy = busyKey !== null;

  const toggle = async (kind: TExtensionKind, name: string, enabled: boolean): Promise<void> => {
    if (busy || !snapshot.owner) return;
    setBusyKey(`${kind}:${name}`);
    setError(null);
    setNote(null);
    try {
      const reply = await paletteRequest<IPaletteExtensionsSnapshot>(path, 'PATCH', { body: { kind, name, enabled } });
      if (!reply.ok) {
        setError(reply.message);
        return;
      }
      setSnapshot(reply.value);
      announceExtensionChange({ name, kind, palette: snapshot.palette, enabled });
      setNote(enabled ? `Enabled ${name}.` : `Disabled ${name}.`);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section className="wb-panel palette-consent"
             data-test-id="palette-extension-settings"
             aria-busy={busy || undefined}
             data-frozen={busy || undefined}>
      <h2 className="wb-panel__title">Extensions</h2>
      <p className="wb-panel__lead">
        {snapshot.owner
          ? 'Enabled by default when installed. Uncheck an extension to disable it on this site without removing the palette.'
          : 'A project owner manages these extensions.'}
      </p>
      <ul className="palette-consent__fields"
          data-test-id="palette-extension-list">
        {groups.map((item) => (
          <li key={`${item.kind}:${item.name}`}
              className="palette-consent__choice"
              data-test-id="palette-extension-row"
              data-extension-kind={item.kind}
              data-extension-name={item.name}>
            <label className="palette-consent__check">
              <input type="checkbox"
                     data-test-id="palette-extension-toggle"
                     data-extension-kind={item.kind}
                     data-extension-name={item.name}
                     checked={item.enabled}
                     disabled={busy || !snapshot.owner}
                     onChange={(event) => void toggle(item.kind, item.name, event.target.checked)} />
              <span className="palette-consent__label">{item.name}</span>
              <span className="wb-pill">{item.kind === 'slot' ? 'UI slot' : item.name === 'mosetta.mcp-tools' ? 'MCP tools' : 'Data point'}</span>
            </label>
            <p className="palette-consent__hint">{item.hint}</p>
          </li>
        ))}
      </ul>
      {error ? <p className="wb-problem"
                  role="alert"
                  data-test-id="palette-extension-error">{error}</p> : null}
      {note || busy ? <p className="wb-panel__lead"
                         role="status"
                         data-test-id="palette-extension-status">{busy ? 'Saving changes…' : note}</p> : null}
    </section>
  );
}

export function PaletteExtensionSettings({ palette, version }: { readonly palette: string; readonly version: string }): ReactElement | null {
  const palettes = useHostCapability('palettes');
  const path = palettes ? paletteExtensionsPath(palettes, { palette, version }) : null;
  const [loaded, setLoaded] = useState<TPaletteReply<IPaletteExtensionsSnapshot> | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    if (!path) return undefined;
    const controller = new AbortController();
    setLoaded(null);
    void paletteRequest<IPaletteExtensionsSnapshot>(path, 'GET', { signal: controller.signal }).then((reply) => {
      if (!controller.signal.aborted) setLoaded(reply);
    });
    return () => controller.abort();
  }, [path, retry]);

  if (!palettes || !path || !loaded) return null;
  if (!loaded.ok) {
    if ([404, 501].includes(loaded.status)) return null;
    return (
      <section className="wb-panel palette-consent"
               aria-label="Extensions">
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
  const snapshot = loaded.value;
  if (!snapshot.slots.length && !snapshot.points.length) return null;
  return <EditPaletteExtensions path={path}
                                initial={snapshot} />;
}
