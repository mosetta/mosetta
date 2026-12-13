import type { ReactElement } from 'react';
import { ENTITY_NAME_RE } from '@mosetta/content';
import type { IPaletteContentChoice, IPaletteContentOffer } from './paletteConsentClient';

export interface IChosenPaletteContent {
  readonly offer: IPaletteContentOffer;
  readonly include: boolean;
  readonly name: string;
  readonly route: string;
}

export function choosePaletteContent(entries: readonly IPaletteContentOffer[], publish = true, server = false): IChosenPaletteContent[] {
  return entries.map((offer) => ({
    offer,
    include: publish && (server || !offer.serverRequired) && !(offer.nameConflict || offer.routeConflict),
    name: offer.nameConflict ? '' : offer.name,
    route: offer.routeConflict ? '' : (offer.pattern ?? ''),
  }));
}

export function paletteContentChoiceOf(choices: readonly IChosenPaletteContent[]): IPaletteContentChoice[] | null {
  const selected: IPaletteContentChoice[] = [];
  const names = new Set<string>();
  const routes = new Set<string>();
  for (const { offer, include, name, route } of choices) {
    if (!include) continue;
    const key = `${offer.kind}/${name}`;
    if (!ENTITY_NAME_RE.test(name) || names.has(key) || (offer.nameConflict && name === offer.name)) return null;
    names.add(key);
    if (offer.kind === 'pages') {
      if (!/^\/[^\s#]*$/.test(route) || routes.has(route) || (offer.routeConflict && route === offer.pattern)) return null;
      routes.add(route);
    }
    selected.push({
      kind: offer.kind,
      name: offer.name,
      ...(name !== offer.name ? { newName: name } : {}),
      ...(offer.kind === 'pages' && route !== offer.pattern ? { pattern: route } : {}),
    });
  }
  return selected;
}

function collisionHint(offer: IPaletteContentOffer): string | null {
  if (offer.nameConflict && offer.routeConflict) return 'This name and route are already in use.';
  if (offer.nameConflict) return 'This name is already in use.';
  return offer.routeConflict ? 'This route is already in use.' : null;
}

export function PaletteContentChoices({ choices, busy, publish, server, onChange }: {
  readonly choices: readonly IChosenPaletteContent[];
  readonly busy: boolean;
  readonly publish: boolean;
  readonly server: boolean;
  readonly onChange: (index: number, patch: Partial<Pick<IChosenPaletteContent, 'include' | 'name' | 'route'>>) => void;
}): ReactElement {
  return (
    <section className="wb-panel"
             data-test-id="palette-install-content">
      <h2 className="wb-panel__title">Pages and prefabs</h2>
      <p className="wb-panel__lead">Items you add are locked and receive updates from this palette. Skip an item or choose a different name or route to keep existing content.</p>
      {!publish ? <p className="wb-panel__lead">You need publish access to add pages and prefabs to this project.</p> : null}
      <ul className="palette-consent__fields">
        {choices.map(({ offer, include, name, route }, index) => {
          const collision = collisionHint(offer);
          const needsServer = offer.serverRequired && !server;
          return (
            <li key={`${offer.kind}/${offer.name}`}
                className="palette-consent__choice"
                data-test-id="palette-install-content-row"
                data-kind={offer.kind}
                data-name={offer.name}>
              <label className="palette-consent__check">
                <input type="checkbox"
                       data-test-id="palette-install-content-include"
                       checked={include}
                       disabled={busy || !publish || needsServer}
                       onChange={(event) => onChange(index, { include: event.target.checked })} />
                <span className="palette-consent__label">{offer.pattern ?? offer.name}</span>
                <span className="wb-pill">{offer.kind === 'pages' ? 'Page' : 'Prefab'}</span>
              </label>
              {collision ? (
                <p className="palette-consent__hint palette-consent__hint--warning"
                   data-test-id="palette-install-content-conflict">
                  {collision}
                </p>
              ) : null}
              {needsServer ? (
                <p className="palette-consent__hint">Available after a project owner approves server actions.</p>
              ) : null}
              {include ? (
                <label className="palette-consent__field">
                  <span>Name</span>
                  <input className="wb-input"
                         data-test-id="palette-install-content-name"
                         placeholder={offer.name}
                         spellCheck={false}
                         disabled={busy}
                         value={name}
                         onChange={(event) => onChange(index, { name: event.target.value })} />
                </label>
              ) : null}
              {include && offer.kind === 'pages' ? (
                <label className="palette-consent__field">
                  <span>Route</span>
                  <input className="wb-input"
                         data-test-id="palette-install-content-route"
                         placeholder={offer.pattern ?? '/my-page'}
                         spellCheck={false}
                         disabled={busy}
                         value={route}
                         onChange={(event) => onChange(index, { route: event.target.value })} />
                </label>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
