import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { Errors } from '@mosetta/core';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import type { IDistribution, IProject } from '../projects/cabinet';
import { SecretsPolicy, SiteSecretsClient } from './secretsClient';
import type { ISaveSecretInput, ISiteSecret, TSecretsList } from './secretsClient';

function SecretsList({ secrets, own, busy, onRemove }: {
  secrets: readonly ISiteSecret[];
  own: string;
  busy: boolean;
  onRemove: (scope: string, name: string) => void;
}): ReactElement {
  if (!secrets.length) return <p className="cab-quiet">Nothing is set yet.</p>;
  return (
    <ul className="cab-secrets__list">
      {secrets.map((s) => (
        <li key={`${s.scope} ${s.name}`}
            className="cab-secrets__item"
            data-test-id="site-secret"
            data-scope={s.scope}
            data-name={s.name}>
          <span className="cab-secrets__name">{s.name}</span>
          <span className="cab-chip"
                title={s.scope}>{SecretsPolicy.scopeWords(s.scope, own)}</span>
          <span className="cab-secrets__value">
            {s.secret ? <span className="cab-secrets__sealed">sealed</span> : <code>{s.value}</code>}
            <span className="cab-secrets__when">{`set ${SecretsPolicy.formatDay(s.updatedAt)}`}</span>
          </span>
          <button type="button"
                  className="cab-button cab-secrets__remove"
                  data-test-id="site-secret-remove"
                  disabled={busy}
                  onClick={() => onRemove(s.scope, s.name)}>Remove</button>
        </li>
      ))}
    </ul>
  );
}

function ScopeFields({ own, namespaces, namespace, moduleName, busy, onNamespace, onModule }: {
  own: string;
  namespaces: readonly string[];
  namespace: string;
  moduleName: string;
  busy: boolean;
  onNamespace: (value: string) => void;
  onModule: (value: string) => void;
}): ReactElement {
  return (
    <div className="cab-secrets__row">
      <label className="cab-secrets__field">
        <span>Given to</span>
        <Select className="cab-secrets__input"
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
        <label className="cab-secrets__field">
          <span>Only the tile (optional)</span>
          <input className="cab-secrets__input cab-secrets__input--mono"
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

function SecretForm({ own, namespaces, busy, onSave }: {
  own: string;
  namespaces: readonly string[];
  busy: boolean;
  onSave: (input: ISaveSecretInput) => Promise<boolean>;
}): ReactElement {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [secret, setSecret] = useState(true);
  const [namespace, setNamespace] = useState(own);
  const [moduleName, setModuleName] = useState('');

  const scope = SecretsPolicy.buildScope(namespace, moduleName);
  const nameIssue = SecretsPolicy.validateName(name);
  const moduleIssue = SecretsPolicy.validateModule(moduleName);
  const canSave = Boolean(!busy && name && value && !nameIssue && !moduleIssue);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!canSave) return;
    if (await onSave({ scope, name, value, secret })) {
      setName('');
      setValue('');
      setModuleName('');
    }
  };

  return (
    <form className="cab-secrets__form"
          data-test-id="site-secret-form"
          onSubmit={(e) => void submit(e)}>
      <div className="cab-secrets__row">
        <label className="cab-secrets__field">
          <span>Name</span>
          <input className="cab-secrets__input cab-secrets__input--mono"
                 data-test-id="site-secret-name"
                 value={name}
                 disabled={busy}
                 placeholder="D1_TOKEN"
                 autoComplete="off"
                 spellCheck={false}
                 onChange={(e) => setName(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))} />
        </label>
        <label className="cab-secrets__field cab-secrets__field--wide">
          <span>Value</span>
          <input className="cab-secrets__input cab-secrets__input--mono"
                 data-test-id="site-secret-value"
                 type={secret ? 'password' : 'text'}
                 value={value}
                 disabled={busy}
                 autoComplete="new-password"
                 spellCheck={false}
                 onChange={(e) => setValue(e.target.value)} />
        </label>
      </div>
      <ScopeFields own={own}
                   namespaces={namespaces}
                   namespace={namespace}
                   moduleName={moduleName}
                   busy={busy}
                   onNamespace={setNamespace}
                   onModule={setModuleName} />
      <label className="cab-secrets__check">
        <input type="checkbox"
               data-test-id="site-secret-sealed"
               checked={secret}
               disabled={busy}
               onChange={(e) => setSecret(e.target.checked)} />
        A secret — sealed, never shown again
      </label>
      <div className="cab-secrets__row">
        <button className="cab-button cab-button--primary"
                type="submit"
                data-test-id="site-secret-save"
                disabled={!canSave}>{busy ? 'Saving…' : 'Save'}</button>
        <span className="cab-secrets__hint">{nameIssue ?? moduleIssue ?? `Given to ${SecretsPolicy.scopeWords(scope, own)} · ${scope}`}</span>
      </div>
    </form>
  );
}

export function SecretsSettings({ site, distributions }: {
  site: IProject;
  distributions: readonly IDistribution[];
}): ReactElement {
  const own = site.namespace ?? site.subdomain;
  const client = useMemo(() => new SiteSecretsClient(site.subdomain), [site.subdomain]);
  const [list, setList] = useState<TSecretsList>({ state: 'loading' });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    client.list().then(
      (secrets) => live && setList({ state: 'ready', secrets }),
      (caught: unknown) => live && setList({ state: 'failed', message: Errors.toError(caught).message }),
    );
    return () => {
      live = false;
    };
  }, [client]);

  const runMutation = useCallback(async (action: () => Promise<readonly ISiteSecret[]>): Promise<boolean> => {
    setBusy(true);
    setProblem(null);
    try {
      const secrets = await action();
      setList({ state: 'ready', secrets });
      return true;
    } catch (caught) {
      setProblem(`Not saved — ${Errors.toError(caught).message}`);
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  const namespaces = [own, ...distributions.map((d) => d.namespace).filter((n) => n !== own)];
  return (
    <section className="cab-settings__section cab-secrets"
             data-test-id="site-secrets"
             aria-busy={busy || list.state === 'loading'}>
      <h2 className="cab-settings__title">{list.state === 'ready' ? `Secrets · ${list.secrets.length}` : 'Secrets'}</h2>
      <p className="cab-settings__text">Values the site&apos;s server code asks for by name — a database token, a mail key. A secret is sealed when it is saved and never shown again, not even to you: to change one, set it anew under the same name. A plain setting is shown as it is.</p>
      {list.state === 'failed' ? <p className="cab-secrets__problem"
                                    role="alert">{`The secrets could not be loaded — ${list.message}`}</p> : null}
      {list.state === 'ready' ? (
        <SecretsList secrets={list.secrets}
                     own={own}
                     busy={busy}
                     onRemove={(scope, name) => void runMutation(() => client.remove(scope, name))} />
      ) : null}
      <SecretForm own={own}
                  namespaces={namespaces}
                  busy={busy}
                  onSave={(input) => runMutation(() => client.save(input))} />
      {problem ? <p className="cab-secrets__problem"
                    role="alert">{problem}</p> : null}
    </section>
  );
}
