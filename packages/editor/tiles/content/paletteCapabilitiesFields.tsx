import type { ReactElement } from 'react';
import type { TActionCapability } from '@mosetta/server-action/core';

export interface IPaletteActionOffer {
  readonly moduleId: string;
  readonly name: string;
  readonly required: readonly TActionCapability[];
  readonly optional: readonly TActionCapability[];
}

export interface IPaletteCapabilityOffer {
  readonly name: TActionCapability;
  readonly required: boolean;
  readonly granted: boolean;
  readonly needsConsent: boolean;
}

export const CAPABILITY_DESCRIPTION: Readonly<Record<TActionCapability, string>> = {
  'block.settings': 'Read the settings of the block that started the action.',
  'content.read': 'Read site content within the caller’s access.',
  'host.outbound': 'Make outbound requests through the project host.',
};

export function paletteActionLabel(action: IPaletteActionOffer): string {
  const module = action.moduleId.split('/').at(-2) ?? action.moduleId;
  return `${module}.${action.name}`;
}

export function offeredCapabilities(actions: readonly IPaletteActionOffer[]): IPaletteCapabilityOffer[] {
  return (Object.keys(CAPABILITY_DESCRIPTION) as TActionCapability[]).flatMap((name) => {
    const required = actions.some((action) => action.required.includes(name));
    if (!required && !actions.some((action) => action.optional.includes(name))) return [];
    return [{ name, required, granted: true, needsConsent: false }];
  });
}

export function PaletteCapabilityFields({ offers, actions, selected, disabled, onToggle }: {
  readonly offers: readonly IPaletteCapabilityOffer[];
  readonly actions: readonly IPaletteActionOffer[];
  readonly selected: ReadonlySet<TActionCapability>;
  readonly disabled: boolean;
  readonly onToggle: (name: TActionCapability, allowed: boolean) => void;
}): ReactElement {
  if (!offers.length) return <p className="wb-panel__lead">This release requests no capabilities.</p>;
  return (
    <ul className="palette-consent__fields"
        data-test-id="palette-capability-matrix">
      {offers.map(({ name, required, needsConsent }) => {
        const enabled = selected.has(name);
        const affected = actions.filter((action) => action.required.includes(name));
        return (
          <li key={name}
              className="palette-consent__choice"
              data-test-id="palette-capability-row"
              data-capability={name}>
            <label className="palette-consent__check">
              <input type="checkbox"
                     data-test-id="palette-capability-toggle"
                     checked={enabled}
                     disabled={disabled}
                     onChange={(event) => onToggle(name, event.target.checked)} />
              <span className="palette-consent__label">{name}</span>
              <span className={`wb-pill${needsConsent ? ' wb-pill--warn' : ''}`}>
                {needsConsent ? 'Approval required' : required ? 'Required' : 'Optional'}
              </span>
            </label>
            <p className="palette-consent__hint">{CAPABILITY_DESCRIPTION[name]}</p>
            {!enabled && affected.length > 0 ? (
              <p className="palette-consent__hint palette-consent__hint--warning"
                 data-test-id="palette-capability-affected">
                {`These actions are unavailable without this capability: ${Array.from(new Set(affected.map(paletteActionLabel))).join(', ')}.`}
              </p>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
