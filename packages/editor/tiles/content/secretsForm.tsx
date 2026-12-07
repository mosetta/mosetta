// List, 2-step removal confirmation, and create/rotate form for Workbench Secrets.
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import { SecretsPolicy } from './secretsClient';
import type { IProjectSecret, ISaveSecretInput } from './secretsClient';

export interface IRotateTarget {
  readonly scope: string;
  readonly name: string;
  readonly secret: boolean;
}

function SecretRow({ entry, own, busy, confirming, onStartRemove, onCancelRemove, onConfirmRemove, onRotate }: {
  readonly entry: IProjectSecret; readonly own: string; readonly busy: boolean; readonly confirming: boolean;
  readonly onStartRemove: () => void; readonly onCancelRemove: () => void; readonly onConfirmRemove: () => void; readonly onRotate: () => void;
}): ReactElement {
  const scopeLabel = SecretsPolicy.scopeWords(entry.scope, own);
  return (
    <li className="wb-secrets__item"
        data-test-id="site-secret"
        data-scope={entry.scope}
        data-name={entry.name}>
      <div className="wb-secrets__item-main">
        <span className="wb-secrets__name">{entry.name}</span>
        <span className="wb-chip"
              title={entry.scope}>{scopeLabel}</span>
        <span className="wb-secrets__value">
          {entry.secret
            ? <span className="wb-secrets__sealed"
                    data-test-id="site-secret-sealed-badge">sealed</span>
            : <code data-test-id="site-secret-plain-value">{entry.value ?? ''}</code>}
          <span className="wb-secrets__when">
            {`updated ${SecretsPolicy.formatDay(entry.updatedAt)}`}
            {entry.updatedBy ? ` · ${entry.updatedBy}` : ''}
          </span>
        </span>
        <div className="wb-secrets__item-actions">
          <button type="button"
                  className="wb-button"
                  data-test-id="site-secret-rotate"
                  disabled={busy}
                  onClick={onRotate}>
            Rotate
          </button>
          <button type="button"
                  className="wb-button"
                  data-test-id="site-secret-remove"
                  disabled={busy}
                  onClick={onStartRemove}>
            Remove
          </button>
        </div>
      </div>
      {confirming ? (
        <div className="wb-secrets__confirm"
             data-test-id="site-secret-confirm-remove"
             role="alert">
          <p className="wb-secrets__confirm-text">
            {`Removing ${entry.name} immediately revokes it from server code in ${scopeLabel} (${entry.scope}). Server actions reading it will fail until it is set again.`}
          </p>
          <div className="wb-actions">
            <button type="button"
                    className="wb-button wb-button--danger"
                    data-test-id="site-secret-remove-confirm"
                    disabled={busy}
                    onClick={onConfirmRemove}>
              Confirm remove
            </button>
            <button type="button"
                    className="wb-button"
                    data-test-id="site-secret-remove-cancel"
                    disabled={busy}
                    onClick={onCancelRemove}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

export function SecretsList({ secrets, own, busy, onRotate, onRemove }: {
  readonly secrets: readonly IProjectSecret[];
  readonly own: string;
  readonly busy: boolean;
  readonly onRotate: (target: IRotateTarget) => void;
  readonly onRemove: (scope: string, name: string) => Promise<boolean>;
}): ReactElement {
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  if (!secrets.length) {
    return (
      <div className="wb-empty"
           data-test-id="site-secrets-empty">
        <p>No secrets or server settings are configured for this project yet.</p>
      </div>
    );
  }
  return (
    <ul className="wb-secrets__list"
        data-test-id="site-secrets-list">
      {secrets.map((entry) => {
        const key = `${entry.scope}\u0000${entry.name}`;
        return (
          <SecretRow key={key}
                     entry={entry}
                     own={own}
                     busy={busy}
                     confirming={pendingKey === key}
                     onStartRemove={() => setPendingKey(key)}
                     onCancelRemove={() => setPendingKey(null)}
                     onConfirmRemove={() => {
                       void onRemove(entry.scope, entry.name).then((ok) => {
                         if (ok) setPendingKey(null);
                       });
                     }}
                     onRotate={() => {
                       setPendingKey(null);
                       onRotate({ scope: entry.scope, name: entry.name, secret: entry.secret });
                     }} />
        );
      })}
    </ul>
  );
}

function ScopeFields({ own, namespaces, namespace, moduleName, busy, onNamespace, onModule }: {
  readonly own: string; readonly namespaces: readonly string[]; readonly namespace: string; readonly moduleName: string;
  readonly busy: boolean; readonly onNamespace: (value: string) => void; readonly onModule: (value: string) => void;
}): ReactElement {
  return (
    <div className="wb-secrets__row">
      <label className="wb-secrets__field">
        <span>Given to</span>
        <Select className="wb-input"
                testId="site-secret-scope"
                ariaLabel="Given to"
                searchable
                value={namespace}
                disabled={busy}
                options={[
                  ...namespaces.map((n) => ({ value: n, label: n === own ? `this site's code (${own})` : n })),
                  { value: '/', label: 'every tile palette — the platform\'s too' },
                ]}
                onChange={onNamespace} />
      </label>
      {namespace !== '/' ? (
        <label className="wb-secrets__field">
          <span>Only the tile (optional)</span>
          <input className="wb-input wb-secrets__input--mono"
                 data-test-id="site-secret-module"
                 value={moduleName}
                 disabled={busy}
                 placeholder="booking"
                 autoComplete="off"
                 spellCheck={false}
                 onChange={(e) => onModule(e.target.value)} />
        </label>
      ) : null}
    </div>
  );
}

function NameValueFields({ name, value, secret, busy, rotating, valueRef, onName, onValue }: {
  readonly name: string; readonly value: string; readonly secret: boolean; readonly busy: boolean;
  readonly rotating: IRotateTarget | null; readonly valueRef: { current: HTMLInputElement | null };
  readonly onName: (value: string) => void; readonly onValue: (value: string) => void;
}): ReactElement {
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

export function SecretForm({ own, namespaces, busy, rotating, onCancelRotate, onSave }: {
  readonly own: string;
  readonly namespaces: readonly string[];
  readonly busy: boolean;
  readonly rotating: IRotateTarget | null;
  readonly onCancelRotate: () => void;
  readonly onSave: (input: ISaveSecretInput) => Promise<boolean>;
}): ReactElement {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [secret, setSecret] = useState(true);
  const [namespace, setNamespace] = useState(own);
  const [moduleName, setModuleName] = useState('');
  const valueRef = useRef<HTMLInputElement | null>(null);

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
      <div className="wb-secrets__form-head">
        <h2 className="wb-panel__title">{rotating ? `Rotate ${rotating.name}` : 'Add or replace a secret'}</h2>
        {rotating ? (
          <button type="button"
                  className="wb-button"
                  data-test-id="site-secret-cancel-rotate"
                  disabled={busy}
                  onClick={resetForm}>
            Cancel rotation
          </button>
        ) : null}
      </div>
      <NameValueFields name={name}
                       value={value}
                       secret={secret}
                       busy={busy}
                       rotating={rotating}
                       valueRef={valueRef}
                       onName={setName}
                       onValue={setValue} />
      <ScopeFields own={own}
                   namespaces={namespaces}
                   namespace={namespace}
                   moduleName={moduleName}
                   busy={busy}
                   onNamespace={setNamespace}
                   onModule={setModuleName} />
      <label className="wb-secrets__check">
        <input type="checkbox"
               data-test-id="site-secret-sealed"
               checked={secret}
               disabled={busy}
               onChange={(e) => setSecret(e.target.checked)} />
        A secret — sealed on the server, never shown again
      </label>
      <div className="wb-actions">
        <button className="wb-button wb-button--main"
                type="submit"
                data-test-id="site-secret-save"
                disabled={!canSave}>
          {busy ? 'Saving…' : rotating ? 'Save rotated value' : 'Save'}
        </button>
        <span className="wb-secrets__hint">{nameIssue ?? moduleIssue ?? `Given to ${SecretsPolicy.scopeWords(scope, own)} · ${scope}`}</span>
      </div>
    </form>
  );
}
