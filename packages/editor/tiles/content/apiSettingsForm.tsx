// Endpoint settings forms: hosted handler editor form, schema-driven fallback form, and copy field.
import { useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { ICatalogEntry } from '@mosetta/content';
import { DiContainer } from '@mosetta/di';
import { useComponent } from '@mosetta/react';
import { SETTINGS_DRAFT_TOKEN } from '@mosetta/react/internal';
import type { ISettingsDraftContract } from '@mosetta/react/internal';
import { Composer, Select } from '@mosetta/ui';
import '@mosetta/ui/composer.css';
import '@mosetta/ui/select.css';
import type { ICatalogCtx, IOffered, TAddressSettings } from './apiClient';
import { editorFacetRef, formRootOf } from './formRoot';
import { hostedPage, hostFallbackOf } from './mountedTree';
import { useMountedTree } from './useMountedTree';

interface ISchemaProperty {
  readonly type?: string;
  readonly description?: string;
  readonly enum?: readonly unknown[];
  readonly maxLength?: number;
  readonly items?: ISchemaProperty;
}

/** the draft an address's form edits — the store a hosted form reads through `useSettingsDraft` */
export class AddressDraft implements ISettingsDraftContract<TAddressSettings> {
  private value: TAddressSettings;

  private readonly listeners = new Set<() => void>();

  constructor(initial: TAddressSettings, private readonly changed: (next: TAddressSettings) => void) {
    this.value = initial;
  }

  snapshot = (): TAddressSettings => this.value;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  update = (patch: Partial<TAddressSettings>): void => {
    const next: TAddressSettings = { ...this.value };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    this.value = next;
    for (const listener of [...this.listeners]) listener();
    this.changed(next);
  };
}

export function CopyField({ value, testId }: { value: string; testId: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  return (
    <div className="api-view__copy">
      <code className="api-view__url"
            data-test-id={testId}>{value}</code>
      <button type="button"
              className="api-view__button"
              onClick={() => {
                void navigator.clipboard?.writeText(value).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                });
              }}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}

/** the editor side of a handler's tile, mounted for an address (its `Endpoint`), editing `draft` */
function HostedEndpointForm({ editor, handler, url, components, draft }: {
  editor: string;
  handler: string;
  url: string | null;
  components: readonly ICatalogEntry[];
  draft: AddressDraft;
}): ReactElement {
  const self = useComponent().reference;
  const [parentDi] = useState(() => {
    const di = new DiContainer();
    di.registerValueOfToken(SETTINGS_DRAFT_TOKEN, draft);
    return di;
  });
  const spec = useMemo(() => {
    const rootReference = formRootOf(components, editor, self);
    return {
      rootReference,
      tree: hostedPage(rootReference, [{
        id: `endpoint-form-${handler}`,
        reference: editor,
        settings: { placement: 'endpoint', handler, ...(url ? { url } : {}) },
        children: [],
      }], hostFallbackOf(self)),
    };
  }, [editor, handler, url, components, self.namespace, self.version]);
  const { ref, failed } = useMountedTree(spec, parentDi);
  return (
    <div className="api-view__form"
         data-test-id="api-endpoint-form">
      {failed ? <p className="api-view__problem">Could not show this handler's form</p> : null}
      {/* the form's own application lives in it; while it loads, the element says so (css) */}
      <div ref={ref}
           className="api-view__form-host" />
    </div>
  );
}

function SchemaPropertyField({ fieldKey, property, current, disabled, onSet }: {
  fieldKey: string;
  property: ISchemaProperty;
  current: unknown;
  disabled: boolean;
  onSet: (key: string, value: unknown) => void;
}): ReactElement {
  const label = property.description ?? fieldKey;
  if (property.type === 'boolean') {
    return (
      <label className="api-view__check">
        <input type="checkbox"
               disabled={disabled}
               checked={current === true}
               onChange={(e) => onSet(fieldKey, e.target.checked || undefined)} />
        <span>{label}</span>
      </label>
    );
  }
  if (property.enum) {
    return (
      <label className="api-view__field">
        <span className="api-view__label">{label}</span>
        <Select className="api-view__input"
                ariaLabel={label}
                disabled={disabled}
                searchable={property.enum.length > 6}
                value={typeof current === 'string' ? current : ''}
                options={[
                  { value: '', label: '—' },
                  ...property.enum.map((option) => ({ value: String(option), label: String(option) })),
                ]}
                onChange={(next) => onSet(fieldKey, next || undefined)} />
      </label>
    );
  }
  if (property.type === 'array' && property.items?.enum) {
    const held = new Set(Array.isArray(current) ? current.map(String) : []);
    return (
      <fieldset className="api-view__field">
        <legend className="api-view__label">{label}</legend>
        {property.items.enum.map((option) => (
          <label key={String(option)}
                 className="api-view__check">
            <input type="checkbox"
                   disabled={disabled}
                   checked={held.has(String(option))}
                   onChange={(e) => {
                     const next = new Set(held);
                     if (e.target.checked) next.add(String(option));
                     else next.delete(String(option));
                     onSet(fieldKey, next.size ? [...next] : undefined);
                   }} />
            <span>{String(option)}</span>
          </label>
        ))}
      </fieldset>
    );
  }
  if (property.type === 'string') {
    const words = (property.maxLength ?? 0) > 200;
    return (
      <div className="api-view__field">
        <span className="api-view__label">{label}</span>
        {words ? (
          <Composer size="roomy"
                    rows={3}
                    maxHeight={200}
                    maxLength={property.maxLength}
                    value={typeof current === 'string' ? current : ''}
                    disabled={disabled}
                    onChange={(next) => onSet(fieldKey, next)} />
        ) : (
          <input className="api-view__input"
                 disabled={disabled}
                 maxLength={property.maxLength}
                 value={typeof current === 'string' ? current : ''}
                 onChange={(e) => onSet(fieldKey, e.target.value)} />
        )}
      </div>
    );
  }
  return <p className="api-view__hint">{`${label}: no field for it here`}</p>;
}

/** a form of a handler's settings drawn from their JSON Schema: words, a choice, a flag, a set of choices */
function SchemaForm({ schema, value, onChange, disabled }: {
  schema: Readonly<Record<string, unknown>>;
  value: TAddressSettings;
  onChange: (next: TAddressSettings) => void;
  disabled: boolean;
}): ReactElement {
  const properties = Object.entries((schema.properties ?? {}) as Record<string, ISchemaProperty>);
  if (!properties.length) return <p className="api-view__hint">This handler takes no settings.</p>;
  const set = (key: string, next: unknown): void => {
    const out = { ...value };
    if (next === undefined || next === '') delete out[key];
    else out[key] = next;
    onChange(out);
  };
  return (
    <div className="api-view__form"
         data-test-id="api-schema-form">
      {properties.map(([key, property]) => (
        <SchemaPropertyField key={key}
                             fieldKey={key}
                             property={property}
                             current={value[key]}
                             disabled={disabled}
                             onSet={set} />
      ))}
    </div>
  );
}

const editorOf = (module: string, editors: ReadonlySet<string>): string | null => {
  const editor = editorFacetRef(module);
  return editors.has(editor) ? editor : null;
};

export function AddressSettings({ offered, url, value, onChange, disabled, catalog }: {
  offered: IOffered;
  url: string | null;
  value: TAddressSettings;
  onChange: (next: TAddressSettings) => void;
  disabled: boolean;
  catalog: ICatalogCtx;
}): ReactElement {
  const editor = offered.kind === 'handler' ? editorOf(offered.module, catalog.editors) : null;
  const latest = useRef(onChange);
  latest.current = onChange;
  const [draft] = useState(() => new AddressDraft(value, (next) => latest.current(next)));
  if (offered.kind === 'action') {
    return (
      <div className="api-view__field">
        <span className="api-view__label">What it takes — the request's JSON body, or a GET's query</span>
        <pre className="api-view__schema"
             data-test-id="api-action-input">{JSON.stringify(offered.input ?? {}, null, 2)}</pre>
      </div>
    );
  }
  if (editor) {
    return (
      <fieldset className="api-view__fieldset"
                disabled={disabled}>
        <HostedEndpointForm editor={editor}
                            handler={offered.name}
                            url={url}
                            components={catalog.components}
                            draft={draft} />
      </fieldset>
    );
  }
  return offered.settings ? (
    <SchemaForm schema={offered.settings}
                value={value}
                onChange={onChange}
                disabled={disabled} />
  ) : <p className="api-view__hint">This handler takes no settings.</p>;
}
