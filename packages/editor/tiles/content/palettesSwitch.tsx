// CONNECTING AND DISCONNECTING the platform's tile palettes, in the workbench (ADR-0059): the
// project's owner turns one off — its blocks leave every page of the site at once, published or
// previewed, and the editor stops offering them; the pages keep them, marked, until it is on again.
// Everyone who edits sees which are on; only an owner switches. The base palette stays on. The
// platform answers at /__mosetta__/distributions; a dev server switches nothing — no switches show.
import { useCallback, useEffect, useState } from 'react';

export const DISTRIBUTIONS_PATH = '/__mosetta__/distributions';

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

/** the switches, asked once — null where the platform has none */
export function usePalettesSwitch(): { switches: IPalettesSwitch | null; set: (namespace: string, on: boolean) => Promise<string | null> } {
  const [switches, setSwitches] = useState<IPalettesSwitch | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(DISTRIBUTIONS_PATH, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as IPalettesSwitch | null;
        if (alive && res.ok && body && Array.isArray(body.distributions)) setSwitches(body);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  const set = useCallback(async (namespace: string, on: boolean): Promise<string | null> => {
    if (!switches) return 'the platform switches no tile palettes here';
    const disabled = on ? switches.disabled.filter((n) => n !== namespace) : [...switches.disabled, namespace];
    try {
      const res = await fetch(DISTRIBUTIONS_PATH, {
        method: 'PUT',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ disabled }),
      });
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      if (!res.ok) return body?.error?.message ?? `the platform answered ${res.status}`;
      // the whole editor reads what is connected — its blocks, its pages' marks — as it loads
      window.location.reload();
      return null;
    } catch {
      return 'the platform could not be reached';
    }
  }, [switches]);
  return { switches, set };
}

/** the switch under a connected palette's card — an owner's; the base palette's says it stays */
export function PaletteSwitch({ namespace, title, switches, onSet }: { namespace: string; title: string; switches: IPalettesSwitch; onSet: (namespace: string, on: boolean) => Promise<string | null> }) {
  const [asking, setAsking] = useState(false);
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const known = switches.distributions.find((d) => d.namespace === namespace);
  // a project's own palette, or one the platform does not list: nothing to switch
  if (!known || !switches.owner) return null;
  if (known.base) return <span className="distributions__switch-note">Always on — the other palettes are built on it</span>;
  const turnOff = async () => {
    setWorking(true);
    setFailure(await onSet(namespace, false));
    setWorking(false);
  };
  return (
    <span className={`distributions__switch${working ? ' distributions__switch--frozen' : ''}`}
          data-test-id="distribution-switch"
          data-distribution={namespace}
          aria-busy={working || undefined}>
      {asking ? (
        <>
          <span className="distributions__switch-note">
            {`Turning ${title} off takes its blocks off every page of this site at once. The pages keep them, marked, until it is on again.`}
          </span>
          <button type="button"
                  className="distributions__switch-button distributions__switch-button--danger"
                  data-test-id="distribution-switch-off"
                  disabled={working}
                  onClick={() => void turnOff()}>
            {working ? 'Turning off…' : 'Turn off'}
          </button>
          <button type="button"
                  className="distributions__switch-button"
                  disabled={working}
                  onClick={() => setAsking(false)}>
            Keep
          </button>
        </>
      ) : (
        <button type="button"
                className="distributions__switch-button distributions__switch-button--quiet"
                data-test-id="distribution-switch-ask"
                onClick={() => setAsking(true)}>
          Turn off for this site
        </button>
      )}
      {failure ? <span className="distributions__switch-failure">{failure}</span> : null}
    </span>
  );
}

/** the palettes this site turned off — each turned on again by an owner */
export function TurnedOff({ switches, onSet }: { switches: IPalettesSwitch; onSet: (namespace: string, on: boolean) => Promise<string | null> }) {
  const [working, setWorking] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const off = switches.distributions.filter((d) => switches.disabled.includes(d.namespace));
  if (!off.length) return null;
  const turnOn = async (namespace: string) => {
    setWorking(namespace);
    setFailure(await onSet(namespace, true));
    setWorking(null);
  };
  return (
    <section className={`distributions__off${working ? ' distributions__switch--frozen' : ''}`}
             data-test-id="distributions-off"
             aria-busy={working ? true : undefined}>
      <h2 className="distributions__off-title">Turned off for this site</h2>
      <p className="distributions__lead">Their blocks show on no page, and the editor does not offer them.</p>
      <ul className="distributions__off-list">
        {off.map((d) => (
          <li key={d.namespace}
              className="distributions__off-item"
              data-test-id="distribution-off"
              data-distribution={d.namespace}>
            <span>{d.title}</span>
            {switches.owner ? (
              <button type="button"
                      className="distributions__switch-button"
                      data-test-id="distribution-switch-on"
                      disabled={working !== null}
                      onClick={() => void turnOn(d.namespace)}>
                {working === d.namespace ? 'Turning on…' : 'Turn on'}
              </button>
            ) : <span className="distributions__switch-note">an owner of the project turns it on</span>}
          </li>
        ))}
      </ul>
      {failure ? <span className="distributions__switch-failure">{failure}</span> : null}
    </section>
  );
}
