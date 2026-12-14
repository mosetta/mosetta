// CONNECTING AND DISCONNECTING the platform's tile palettes, in the workbench: on a
// palette's own page, a toggle beside its name. The project's owner turns one off — its blocks leave
// every page of the site at once, published or previewed, and the editor stops offering them; the
// pages keep them, marked, until it is on again. Everyone who edits sees whether it is on; only an
// owner switches; the base palette stays on. The host answers where it declares `palettes` — it
// holds the switch and checks who may turn it; a host that declares none (a dev server): no toggle.
import { useCallback, useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { announceExtensionChange } from '../workbench/extensionChanges';
import { useHostCapability } from '../workbench/projectInfo';

interface ISwitchable {
  readonly namespace: string;
  readonly title: string;
  readonly base: boolean;
}

export interface IPalettesSwitch {
  /** the platform's palettes a project may switch */
  readonly distributions: readonly ISwitchable[];
  readonly disabled: readonly string[];
  /** this person owns the project: they switch */
  readonly owner: boolean;
}

/** the switches, asked once — null where the host keeps none */
export function usePalettesSwitch(): { switches: IPalettesSwitch | null; set: (namespace: string, on: boolean) => Promise<string | null> } {
  const path = useHostCapability('palettes');
  const [switches, setSwitches] = useState<IPalettesSwitch | null>(null);
  useEffect(() => {
    if (!path) return undefined;
    let alive = true;
    fetch(path, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as IPalettesSwitch | null;
        if (alive && res.ok && body && Array.isArray(body.distributions)) setSwitches(body);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [path]);
  const set = useCallback(async (namespace: string, on: boolean): Promise<string | null> => {
    if (!switches || !path) return 'this host switches no tile palettes';
    const disabled = on ? switches.disabled.filter((n) => n !== namespace) : [...switches.disabled, namespace];
    try {
      const res = await fetch(path, {
        method: 'PUT',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ disabled }),
      });
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      if (!res.ok) return body?.error?.message ?? `the platform answered ${res.status}`;
      // the whole editor reads what is connected — its blocks, its pages' marks — as it loads
      announceExtensionChange({ kind: 'palette', palette: namespace, enabled: on });
      window.location.reload();
      return null;
    } catch {
      // fallback: network failure is returned to the caller as an inline message
      return 'the platform could not be reached';
    }
  }, [path, switches]);
  return { switches, set };
}

/**
 * The toggle beside a palette's name: on or off for this site. An owner turns it — off only after
 * saying what that does; the base palette's stays on; anyone else sees it and cannot turn it.
 * Nothing for a palette the platform does not switch (a project's own).
 */
export function PaletteToggle({ namespace, title, switches, onSet }: { namespace: string; title: string; switches: IPalettesSwitch; onSet: (namespace: string, on: boolean) => Promise<string | null> }): ReactElement | null {
  const [asking, setAsking] = useState(false);
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const known = switches.distributions.find((d) => d.namespace === namespace);
  if (!known) return null;
  const on = !switches.disabled.includes(namespace);
  const locked = known.base || !switches.owner;
  const why = known.base
    ? 'Always on — the other palettes are built on it'
    : !switches.owner ? 'Only an owner of the project turns it on or off' : on ? `Turn ${title} off for this site` : `Turn ${title} on for this site`;
  const turn = async (next: boolean) => {
    setWorking(true);
    setFailure(null);
    const failed = await onSet(namespace, next);
    // done: the page reloads with the new switch; failed: it thaws and says why
    if (failed) {
      setFailure(failed);
      setWorking(false);
      setAsking(false);
    }
  };
  return (
    <div className={`palette-toggle${working ? ' palette-toggle--frozen' : ''}`}
         data-test-id="palette-toggle"
         data-distribution={namespace}
         data-on={on || undefined}
         aria-busy={working || undefined}>
      <div className="palette-toggle__row">
        <span className="palette-toggle__state">{on ? 'On for this site' : 'Off for this site'}</span>
        <button type="button"
                role="switch"
                aria-checked={on}
                aria-label={why}
                data-tooltip={why}
                data-test-id="palette-toggle-switch"
                className="palette-toggle__switch"
                disabled={locked || working}
                onClick={() => (on ? setAsking(true) : void turn(true))}>
          <span className="palette-toggle__knob" />
        </button>
      </div>
      {asking && on ? (
        <div className="palette-toggle__ask"
             data-test-id="palette-toggle-ask">
          <p className="palette-toggle__words">
            {`Turning ${title} off takes its blocks off every page of this site at once, and the editor stops offering them. The pages keep them, marked, until it is on again.`}
          </p>
          <div className="palette-toggle__actions">
            <button type="button"
                    className="palette-toggle__button"
                    disabled={working}
                    onClick={() => setAsking(false)}>
              Keep it on
            </button>
            <button type="button"
                    className="palette-toggle__button palette-toggle__button--danger"
                    data-test-id="palette-toggle-off"
                    disabled={working}
                    onClick={() => void turn(false)}>
              {working ? 'Turning off…' : 'Turn off'}
            </button>
          </div>
        </div>
      ) : null}
      {failure ? <span className="palette-toggle__failure">{failure}</span> : null}
    </div>
  );
}
