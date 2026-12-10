// Create and rotate form for Workbench Secrets (placed at top of /workbench/secrets).
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { Select } from '@mosetta/ui';
import type { ISelectOption } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import { SecretsPolicy } from './secretsClient';
import type { ISaveSecretInput } from './secretsClient';

export interface IRotateTarget {
  readonly scope: string;
  readonly name: string;
  readonly secret: boolean;
}

interface IScopeFieldsProps {
  readonly own: string;
  readonly namespaces: readonly string[];
  readonly namespace: string;
  readonly moduleName: string;
  readonly tileOptions: readonly ISelectOption[];
  readonly busy: boolean;
  readonly onNamespace: (value: string) => void;
  readonly onModule: (value: string) => void;
}

function ScopeFields(props: IScopeFieldsProps): ReactElement {
  const { namespaces, namespace, moduleName, tileOptions, busy, onNamespace, onModule } = props;
  const paletteOptions: ISelectOption[] = namespaces
    .filter((n) => n !== '/' && n !== '@host')
    .map((n) => ({ value: n, label: n, group: 'Connected palettes' }));
  const scopeOptions: ISelectOption[] = [
    ...paletteOptions,
    { value: '/', label: 'All palettes', group: 'Shared' },
    { value: '@host', label: 'Platform host (@host)', group: 'System' },
  ];
  return (
    <div className="wb-secrets__scope-stack">
      <div className="wb-secrets__field">
        <span>Scope</span>
        <Select className="wb-input"
                testId="site-secret-scope"
                ariaLabel="Scope"
                searchable
                value={namespace}
                disabled={busy}
                options={scopeOptions}
                onChange={onNamespace} />
        <span className="wb-secrets__hint"
              data-test-id="site-secret-scope-hint">{SecretsPolicy.scopeHint(namespace, moduleName)}</span>
      </div>
      {namespace !== '/' && namespace !== '@host' ? (
        <div className="wb-secrets__field">
          <span>Only this tile (optional)</span>
          <Select className="wb-input"
                  testId="site-secret-module"
                  ariaLabel="Only this tile"
                  searchable
                  value={moduleName}
                  disabled={busy}
                  options={tileOptions}
                  placeholder="All tiles in this scope"
                  searchPlaceholder="Filter published tiles…"
                  emptyLabel="No published tiles in this scope"
                  onChange={onModule} />
        </div>
      ) : null}
    </div>
  );
}

interface INameValueFieldsProps {
  readonly name: string;
  readonly value: string;
  readonly secret: boolean;
  readonly busy: boolean;
  readonly rotating: IRotateTarget | null;
  readonly valueRef: { current: HTMLInputElement | null };
  readonly onName: (value: string) => void;
  readonly onValue: (value: string) => void;
}

function NameValueFields(props: INameValueFieldsProps): ReactElement {
  const { name, value, secret, busy, rotating, valueRef, onName, onValue } = props;
  return (
    <div className="wb-secrets__row">
      <label className="wb-secrets__field">
        <span>Name</span>
        <input className="wb-input wb-secrets__input--mono"
               data-test-id="site-secret-name"
               value={name}
               disabled={busy}
               placeholder="D1_TOKEN"
               autoComplete="off"
               spellCheck={false}
               onChange={(e) => onName(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))} />
      </label>
      <label className="wb-secrets__field wb-secrets__field--wide">
        <span>{rotating ? 'New value' : 'Value'}</span>
        <input ref={valueRef}
               className="wb-input wb-secrets__input--mono"
               data-test-id="site-secret-value"
               type={secret ? 'password' : 'text'}
               value={value}
               disabled={busy}
               autoComplete="new-password"
               spellCheck={false}
               onChange={(e) => onValue(e.target.value)} />
      </label>
    </div>
  );
}

export interface ISecretFormProps {
  readonly own: string;
  readonly namespaces: readonly string[];
  readonly tilesByNamespace: Readonly<Record<string, readonly string[]>>;
  readonly busy: boolean;
  readonly rotating: IRotateTarget | null;
  readonly onCancelRotate: () => void;
  readonly onSave: (input: ISaveSecretInput) => Promise<boolean>;
}

function buildTileOptions(tiles: readonly string[], currentModule: string): readonly ISelectOption[] {
  const options: ISelectOption[] = [
    { value: '', label: 'All tiles in this scope', description: 'Shared across every tile in this scope' },
  ];
  const seen = new Set<string>();
  for (const tile of tiles) {
    seen.add(tile);
    options.push({ value: tile, label: tile });
  }
  if (currentModule && !seen.has(currentModule)) {
    options.push({ value: currentModule, label: currentModule, description: 'Existing secret target' });
  }
  return options;
}

function SecretFormHeader(props: {
  readonly rotating: IRotateTarget | null;
  readonly busy: boolean;
  readonly onReset: () => void;
}): ReactElement {
  const { rotating, busy, onReset } = props;
  return (
    <div className="wb-secrets__form-head">
      <h2 className="wb-panel__title">{rotating ? `Rotate ${rotating.name}` : 'Add or replace a secret'}</h2>
      {rotating ? (
        <button type="button"
                className="wb-button"
                data-test-id="site-secret-cancel-rotate"
                disabled={busy}
                onClick={onReset}>
          Cancel rotation
        </button>
      ) : null}
    </div>
  );
}

export function SecretForm(props: ISecretFormProps): ReactElement {
  const { own, namespaces, tilesByNamespace, busy, rotating, onCancelRotate, onSave } = props;
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [secret, setSecret] = useState(true);
  const defaultNs = useMemo(() => SecretsPolicy.defaultNamespace(own, namespaces), [own, namespaces]);
  const [namespace, setNamespace] = useState(defaultNs);
  const [moduleName, setModuleName] = useState('');
  const valueRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!rotating && namespace && namespace !== '/' && namespace !== '@host' && !namespaces.includes(namespace)) {
      setNamespace(defaultNs);
    }
  }, [rotating, namespace, namespaces, defaultNs]);

  useEffect(() => {
    if (!rotating) return;
    const parsed = SecretsPolicy.parseScope(rotating.scope, own);
    setName(rotating.name);
    setValue('');
    setSecret(rotating.secret);
    setNamespace(parsed.namespace);
    setModuleName(parsed.moduleName);
    valueRef.current?.focus();
  }, [rotating, own]);

  const availableTiles = tilesByNamespace[namespace] ?? [];
  const tileOptions = useMemo(() => buildTileOptions(availableTiles, moduleName), [availableTiles, moduleName]);
  const scope = SecretsPolicy.buildScope(namespace, moduleName);
  const nameIssue = SecretsPolicy.validateName(name);
  const moduleIssue = SecretsPolicy.validateModule(moduleName);
  const canSave = Boolean(!busy && name && value && !nameIssue && !moduleIssue);
  const resetForm = (): void => {
    setName('');
    setValue('');
    setModuleName('');
    onCancelRotate();
  };

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!canSave) return;
    if (await onSave({ scope, name, value, secret })) resetForm();
  };

  return (
    <form className="wb-panel wb-secrets__form"
          data-test-id="site-secret-form"
          onSubmit={(e) => void submit(e)}>
      <SecretFormHeader rotating={rotating}
                        busy={busy}
                        onReset={resetForm} />
      <ScopeFields own={own}
                   namespaces={namespaces}
                   namespace={namespace}
                   moduleName={moduleName}
                   tileOptions={tileOptions}
                   busy={busy}
                   onNamespace={(next) => {
                     setNamespace(next);
                     setModuleName('');
                   }}
                   onModule={setModuleName} />
      <NameValueFields name={name}
                       value={value}
                       secret={secret}
                       busy={busy}
                       rotating={rotating}
                       valueRef={valueRef}
                       onName={setName}
                       onValue={setValue} />
      <label className="wb-secrets__check">
        <input type="checkbox"
               data-test-id="site-secret-sealed"
               checked={secret}
               disabled={busy}
               onChange={(e) => setSecret(e.target.checked)} />
        A secret — sealed on the server, never shown again
      </label>
      <div className="wb-form-footer">
        <span className="wb-secrets__hint">{nameIssue ?? moduleIssue ?? `Target: ${scope}`}</span>
        <div className="wb-form-footer__primary">
          <button className="wb-button wb-button--main"
                  type="submit"
                  data-test-id="site-secret-save"
                  disabled={!canSave}>
            {busy ? 'Saving…' : rotating ? 'Save rotated value' : 'Save'}
          </button>
        </div>
      </div>
    </form>
  );
}
