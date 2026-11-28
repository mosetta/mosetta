import { useState } from 'react';
import type { ReactElement } from 'react';
import { STYLE_PROPERTIES } from '@mosetta/core';
import type { IStyleProperty, IStyleVariable, TStyles, TStyleState } from '@mosetta/core';
import { ClassNames } from '../cn';
import { StylerModel } from '../stylerModel';

// The form half of the STYLER (the runtime half is `useStyler` in @mosetta/react): a block's
// editor facet drops it in with the block's parts and the node's `styles` setting, and its users
// restyle each part — always, under the pointer, or on a narrow screen — from the properties the
// styler allows. Only the properties set are listed; "Add a style" offers the rest by group.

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

const NO_VARIABLES: readonly IStyleVariable[] = [];
const FIELD_CLASS = 'dui:h-8 dui:w-full dui:min-w-0 dui:rounded-md dui:border dui:border-input dui:bg-transparent dui:px-2 dui:text-sm';
const NARROW_SELECT_CLASS = 'dui:h-8 dui:w-9 dui:shrink-0 dui:rounded-md dui:border dui:border-input dui:bg-transparent dui:px-1 dui:text-sm';

function tabClass(active: boolean): string {
  return ClassNames.join(
    'dui:h-7 dui:rounded-md dui:px-2 dui:text-xs dui:font-medium',
    active ? 'dui:bg-foreground dui:text-background' : 'dui:text-muted-foreground dui:hover:bg-accent',
  );
}

interface IVariableSelectProps {
  readonly property: IStyleProperty;
  readonly suitable: readonly IStyleVariable[];
  readonly variable: IStyleVariable | null;
  readonly onChange: (value: string) => void;
}

function VariableSelect({ property, suitable, variable, onChange }: IVariableSelectProps): ReactElement | null {
  if (!suitable.length) return null;
  return (
    <select className={variable ? FIELD_CLASS : NARROW_SELECT_CLASS}
            aria-label={`${property.label} from the theme`}
            data-style-variable={property.name}
            data-tooltip="Take it from the theme: it changes with the theme"
            value={variable ? variable.name : ''}
            onChange={(e) => onChange(e.target.value ? `var(${e.target.value})` : (variable?.value ?? ''))}>
      <option value="">{variable ? 'a value of its own' : '◐'}</option>
      {suitable.map((v) => (
        <option key={v.name}
                value={v.name}>
          {v.label}{v.value ? ` · ${v.value}` : ''}
        </option>
      ))}
    </select>
  );
}

interface IPropertyInputProps {
  readonly property: IStyleProperty;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly variables: readonly IStyleVariable[];
}

function PropertyInput({ property, value, onChange, variables }: IPropertyInputProps): ReactElement {
  if (property.input === 'choice') {
    return (
      <select className={FIELD_CLASS}
              value={value}
              data-style-field={property.name}
              onChange={(e) => onChange(e.target.value)}>
        <option value="">—</option>
        {(property.choices ?? []).map((choice) => (
          <option key={choice}
                  value={choice}>
            {choice}
          </option>
        ))}
      </select>
    );
  }
  const suitable = StylerModel.suitableVariables(property, variables);
  const variable = StylerModel.matchVariable(value, variables);
  const swatch = variable?.value ?? value;
  const placeholder = property.placeholder ?? (property.input === 'color' ? '#1b1f33 or var(--theme-accent)' : '');

  return (
    <div className="dui:flex dui:w-full dui:min-w-0 dui:items-center dui:gap-1">
      {property.input === 'color' && (
        <input type="color"
               aria-label={`${property.label} colour`}
               className="dui:h-8 dui:w-8 dui:shrink-0 dui:cursor-pointer dui:rounded-md dui:border dui:border-input dui:bg-transparent dui:p-0.5"
               value={StylerModel.HEX_PATTERN.test(swatch) ? swatch : '#000000'}
               onChange={(e) => onChange(e.target.value)} />
      )}
      {variable ? null : (
        <input className={FIELD_CLASS}
               value={value}
               placeholder={placeholder}
               spellCheck={false}
               data-style-field={property.name}
               onChange={(e) => onChange(e.target.value)} />
      )}
      <VariableSelect property={property}
                      suitable={suitable}
                      variable={variable}
                      onChange={onChange} />
    </div>
  );
}

interface IDeclarationRowProps {
  readonly property: IStyleProperty;
  readonly value: string;
  readonly variables: readonly IStyleVariable[];
  readonly onChange: (value: string) => void;
  readonly onRemove: () => void;
}

function DeclarationRow({ property, value, variables, onChange, onRemove }: IDeclarationRowProps): ReactElement {
  return (
    <div className="dui:grid dui:grid-cols-[96px_1fr_auto] dui:items-center dui:gap-2">
      <span className="dui:truncate dui:text-xs dui:text-muted-foreground">{property.label}</span>
      <PropertyInput property={property}
                     value={value}
                     variables={variables}
                     onChange={onChange} />
      <button type="button"
              className="dui:h-8 dui:w-8 dui:rounded-md dui:text-muted-foreground dui:hover:bg-accent"
              aria-label={`Remove ${property.label}`}
              data-tooltip={`Remove ${property.label.toLowerCase()} — the block's own look comes back`}
              onClick={onRemove}>
        ×
      </button>
    </div>
  );
}

export function StylerForm({ parts, value, onChange, variables = NO_VARIABLES }: IStylerFormProps): ReactElement {
  const [part, setPart] = useState(parts[0]?.name ?? 'root');
  const [state, setState] = useState<TStyleState>('base');
  const styles = value ?? {};
  const declarations = styles[part]?.[state] ?? {};
  const setNames = Object.keys(declarations);

  function write(next: Record<string, string>): void {
    onChange(StylerModel.updateDeclarations({ styles, part, state, next }));
  }

  const remaining = StylerModel.remainingProperties(declarations);
  const groups = StylerModel.availableGroups(remaining);

  return (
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
                    className={tabClass(p.name === part)}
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
        {StylerModel.STATES.map((s) => (
          <button key={s.state}
                  type="button"
                  role="tab"
                  aria-selected={s.state === state}
                  className={tabClass(s.state === state)}
                  data-styler-state={s.state}
                  data-tooltip={s.hint}
                  onClick={() => setState(s.state)}>
            {s.label}
            {styles[part]?.[s.state] ? ' •' : ''}
          </button>
        ))}
      </div>
      {setNames.map((name) => {
        const property = STYLE_PROPERTIES.find((p) => p.name === name);
        if (!property) return null;
        return (
          <DeclarationRow key={name}
                          property={property}
                          value={declarations[name] ?? ''}
                          variables={variables}
                          onChange={(nextValue) => write({ ...declarations, [name]: nextValue })}
                          onRemove={() => {
                            const { [name]: _gone, ...rest } = declarations;
                            write(rest);
                          }} />
        );
      })}
      <select className="dui:h-8 dui:w-full dui:rounded-md dui:border dui:border-dashed dui:border-input dui:bg-transparent dui:px-2 dui:text-sm dui:text-muted-foreground"
              value=""
              data-styler-add
              aria-label="Add a style"
              onChange={(e) => {
                if (e.target.value) write({ ...declarations, [e.target.value]: '' });
              }}>
        <option value="">{setNames.length ? 'Add another style…' : 'Add a style…'}</option>
        {groups.map((group) => (
          <optgroup key={group}
                    label={StylerModel.GROUP_LABELS[group]}>
            {remaining.filter((p) => p.group === group).map((p) => (
              <option key={p.name}
                      value={p.name}>
                {p.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </div>
  );
}
