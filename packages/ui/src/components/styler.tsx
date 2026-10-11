import { useState } from 'react';
import { STYLE_PROPERTIES } from '@mosetta/core';
import type { IStyleProperty, IStyleVariable, TStyles, TStyleState } from '@mosetta/core';
import { cn } from '../cn';

// The form half of the STYLER (the runtime half is `useStyler` in @mosetta/react): a block's
// editor facet drops it in with the block's parts and the node's `styles` setting, and its users
// restyle each part — always, under the pointer, or on a narrow screen — from the properties the
// styler allows. Only the properties set are listed; "Add a style" offers the rest by group.
//
//   <StylerForm parts={[{ name: 'root', label: 'Button' }]}
//               value={draft.styles}
//               variables={useThemeVariables()}
//               onChange={(styles) => update({ styles })} />
//
// `variables` — the theme variables around the block (the editor knows them): a colour, a font or
// a size may name one (`var(--theme-accent)`) instead of a literal, and follows the theme then.

export interface IStylerPart {
  /** the name the block's runtime marks the element with (`styler.part('root')`) */
  readonly name: string;
  /** what the form calls it */
  readonly label: string;
}

export interface IStylerFormProps {
  readonly parts: readonly IStylerPart[];
  readonly value: TStyles | undefined;
  readonly onChange: (styles: TStyles) => void;
  /** the theme variables a value may name; none — literals only */
  readonly variables?: readonly IStyleVariable[];
}

const STATES: readonly { state: TStyleState; label: string; hint: string }[] = [
  { state: 'base', label: 'Always', hint: 'How the part looks' },
  { state: 'hover', label: 'Hover', hint: 'Under the pointer' },
  { state: 'current', label: 'Current', hint: 'The link to where the reader is: this page, the chosen category or language' },
  { state: 'mobile', label: 'Mobile', hint: 'On screens up to 640px wide' },
];

const GROUP_LABELS: Record<IStyleProperty['group'], string> = {
  text: 'Text',
  box: 'Box',
  border: 'Border',
  layout: 'Layout',
  effects: 'Effects',
};

const tab = (active: boolean) => cn(
  'dui:h-7 dui:rounded-md dui:px-2 dui:text-xs dui:font-medium',
  active ? 'dui:bg-foreground dui:text-background' : 'dui:text-muted-foreground dui:hover:bg-accent',
);

const HEX = /^#[0-9a-f]{6}$/i;
const VAR_RE = /^var\((--[a-z0-9-]+)\)$/;

/** which theme variables suit a property: colours for a colour, fonts for a font, the rest for sizes */
function kindOf(property: IStyleProperty): IStyleVariable['kind'] | null {
  if (property.input === 'choice') return null;
  if (property.input === 'color') return 'color';
  return property.name === 'fontFamily' ? 'font' : 'value';
}

function PropertyInput({ property, value, onChange, variables }: {
  property: IStyleProperty;
  value: string;
  onChange: (value: string) => void;
  variables: readonly IStyleVariable[];
}) {
  const field = 'dui:h-8 dui:w-full dui:min-w-0 dui:rounded-md dui:border dui:border-input dui:bg-transparent dui:px-2 dui:text-sm';
  const kind = kindOf(property);
  const suitable = kind ? variables.filter((v) => v.kind === kind) : [];
  const named = VAR_RE.exec(value.trim())?.[1] ?? null;
  const variable = named ? variables.find((v) => v.name === named) ?? null : null;
  // a value naming a variable shows that variable's colour in the swatch
  const swatch = variable?.value ?? value;
  // naming a variable, the list IS the value (the text field steps aside); a literal keeps the
  // field and a narrow list beside it
  const themed = suitable.length ? (
    <select className={variable
      ? 'dui:h-8 dui:w-full dui:min-w-0 dui:rounded-md dui:border dui:border-input dui:bg-transparent dui:px-2 dui:text-sm'
      : 'dui:h-8 dui:w-9 dui:shrink-0 dui:rounded-md dui:border dui:border-input dui:bg-transparent dui:px-1 dui:text-sm'}
            aria-label={`${property.label} from the theme`}
            data-style-variable={property.name}
            data-tooltip="Take it from the theme: it changes with the theme"
            value={variable ? variable.name : ''}
            onChange={(e) => onChange(e.target.value ? `var(${e.target.value})` : (variable?.value ?? ''))}>
      {/* closed, a literal's list is a glyph wide — the field keeps the room */}
      <option value="">{variable ? 'a value of its own' : '◐'}</option>
      {suitable.map((v) => <option key={v.name}
                                   value={v.name}>{v.label}{v.value ? ` · ${v.value}` : ''}</option>)}
    </select>
  ) : null;
  if (property.input === 'choice') {
    return (
      <select className={field}
              value={value}
              data-style-field={property.name}
              onChange={(e) => onChange(e.target.value)}>
        <option value="">—</option>
        {property.choices!.map((c) => <option key={c}
                                              value={c}>{c}</option>)}
      </select>
    );
  }
  return (
    <div className="dui:flex dui:w-full dui:min-w-0 dui:items-center dui:gap-1">
      {property.input === 'color' && (
        <input type="color"
               aria-label={`${property.label} colour`}
               className="dui:h-8 dui:w-8 dui:shrink-0 dui:cursor-pointer dui:rounded-md dui:border dui:border-input dui:bg-transparent dui:p-0.5"
               value={HEX.test(swatch) ? swatch : '#000000'}
               onChange={(e) => onChange(e.target.value)} />
      )}
      {variable ? null : (
        <input className={field}
               value={value}
               placeholder={property.placeholder ?? (property.input === 'color' ? '#1b1f33 or var(--theme-accent)' : '')}
               spellCheck={false}
               data-style-field={property.name}
               onChange={(e) => onChange(e.target.value)} />
      )}
      {themed}
    </div>
  );
}

const NO_VARIABLES: readonly IStyleVariable[] = [];

export function StylerForm({ parts, value, onChange, variables = NO_VARIABLES }: IStylerFormProps) {
  const [part, setPart] = useState(parts[0]?.name ?? 'root');
  const [state, setState] = useState<TStyleState>('base');
  const styles = value ?? {};
  const declarations = styles[part]?.[state] ?? {};
  const set = Object.keys(declarations);

  const write = (next: Record<string, string>) => {
    const partStyles = { ...styles[part], [state]: next };
    if (!Object.keys(next).length) delete (partStyles as Record<string, unknown>)[state];
    const all = { ...styles, [part]: partStyles };
    if (!Object.keys(partStyles).length) delete (all as Record<string, unknown>)[part];
    onChange(all);
  };
  const remaining = STYLE_PROPERTIES.filter((p) => !set.includes(p.name));
  const groups = [...new Set(remaining.map((p) => p.group))];

  return (
    // the styles of a block's parts: in an editor's settings, the Styles tab (data-inspector-tab)
    <div className="dui:flex dui:flex-col dui:gap-2"
         data-styler
         data-inspector-tab="styles">
      {parts.length > 1 && (
        <div className="dui:flex dui:flex-wrap dui:gap-1"
             role="tablist"
             aria-label="Part">
          {parts.map((p) => (
            <button key={p.name}
                    type="button"
                    role="tab"
                    aria-selected={p.name === part}
                    className={tab(p.name === part)}
                    data-styler-part={p.name}
                    data-tooltip={`Style the ${p.label.toLowerCase()}`}
                    onClick={() => setPart(p.name)}>
              {p.label}
              {styles[p.name] ? ' •' : ''}
            </button>
          ))}
        </div>
      )}
      <div className="dui:flex dui:gap-1"
           role="tablist"
           aria-label="When">
        {STATES.map((s) => (
          <button key={s.state}
                  type="button"
                  role="tab"
                  aria-selected={s.state === state}
                  className={tab(s.state === state)}
                  data-styler-state={s.state}
                  data-tooltip={s.hint}
                  onClick={() => setState(s.state)}>
            {s.label}
            {styles[part]?.[s.state] ? ' •' : ''}
          </button>
        ))}
      </div>
      {set.map((name) => {
        const property = STYLE_PROPERTIES.find((p) => p.name === name)!;
        return (
          <div key={name}
               className="dui:grid dui:grid-cols-[96px_1fr_auto] dui:items-center dui:gap-2">
            <span className="dui:truncate dui:text-xs dui:text-muted-foreground">{property.label}</span>
            <PropertyInput property={property}
                           value={declarations[name] ?? ''}
                           variables={variables}
                           onChange={(v) => write({ ...declarations, [name]: v })} />
            <button type="button"
                    className="dui:h-8 dui:w-8 dui:rounded-md dui:text-muted-foreground dui:hover:bg-accent"
                    aria-label={`Remove ${property.label}`}
                    data-tooltip={`Remove ${property.label.toLowerCase()} — the block's own look comes back`}
                    onClick={() => {
                      const { [name]: _gone, ...rest } = declarations;
                      write(rest);
                    }}>
              ×
            </button>
          </div>
        );
      })}
      <select className="dui:h-8 dui:w-full dui:rounded-md dui:border dui:border-dashed dui:border-input dui:bg-transparent dui:px-2 dui:text-sm dui:text-muted-foreground"
              value=""
              data-styler-add
              aria-label="Add a style"
              onChange={(e) => {
                if (e.target.value) write({ ...declarations, [e.target.value]: '' });
              }}>
        <option value="">{set.length ? 'Add another style…' : 'Add a style…'}</option>
        {groups.map((g) => (
          <optgroup key={g}
                    label={GROUP_LABELS[g]}>
            {remaining.filter((p) => p.group === g).map((p) => <option key={p.name}
                                                                       value={p.name}>{p.label}</option>)}
          </optgroup>
        ))}
      </select>
    </div>
  );
}
