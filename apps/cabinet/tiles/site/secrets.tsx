// A SITE'S SECRETS, its owner's to set: what the site's server code asks for by name — a database
// token, a mail key, a sender address. A secret is sealed when it is saved and never shown again,
// to nobody; a plain setting is shown as it is. Each value is given to the code of a SCOPE: the
// site's own code (its namespace — the default), every distribution of the site, or one module.
//
// The tab is frozen while a change is on its way, until the list the platform answers arrives.
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { IDistribution, IProject } from '../projects/cabinet';

interface ISecret {
  readonly scope: string;
  readonly name: string;
  readonly secret: boolean;
  /** a plain setting's value; a secret's never comes */
  readonly value?: string;
  readonly updatedAt: string;
  readonly updatedBy: string | null;
}

type TList = { state: 'loading' } | { state: 'failed'; message: string } | { state: 'ready'; secrets: readonly ISecret[] };

const NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const MODULE_RE = /^[a-z][A-Za-z0-9]{0,63}$/;

/** the words for a scope, as the list and the form say it */
function scopeWords(scope: string, own: string): string {
  if (scope === '/') return 'every tile palette';
  if (scope === `/${own}`) return 'this site\'s code';
  const [, namespace, module] = scope.split('/');
  return module ? `${namespace} · ${module}` : namespace;
}

const day = (iso: string): string => new Date(iso).toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' });

async function answered(res: Response): Promise<readonly ISecret[]> {
  const body = (await res.json()) as { secrets?: ISecret[]; error?: { code: string; message?: string } };
  if (!res.ok || !body.secrets) throw new Error(body.error?.message ?? `the platform answered ${res.status}`);
  return body.secrets;
}

export function SecretsSettings({ site, distributions }: { site: IProject; distributions: readonly IDistribution[] }) {
  const own = site.namespace ?? site.subdomain;
  // the site's own host answers — its root key seals them; the cabinet's Worker only vouches for the person
  const url = `/__mosetta__/sites/${encodeURIComponent(site.subdomain)}/secrets`;
  const [list, setList] = useState<TList>({ state: 'loading' });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [secret, setSecret] = useState(true);
  const [namespace, setNamespace] = useState(own);
  const [module, setModule] = useState('');

  useEffect(() => {
    let live = true;
    fetch(url).then(answered).then(
      (secrets) => live && setList({ state: 'ready', secrets }),
      (e: unknown) => live && setList({ state: 'failed', message: String((e as Error)?.message ?? e) }),
    );
    return () => {
      live = false;
    };
  }, [url]);

  const change = useCallback(async (method: 'PUT' | 'DELETE', body: Record<string, unknown>): Promise<boolean> => {
    setBusy(true);
    setProblem(null);
    try {
      const secrets = await answered(await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
      setList({ state: 'ready', secrets });
      return true;
    } catch (e) {
      setProblem(`Not saved — ${String((e as Error)?.message ?? e)}`);
      return false;
    } finally {
      setBusy(false);
    }
  }, [url]);

  const scope = namespace === '/' ? '/' : `/${namespace}${module.trim() ? `/${module.trim()}` : ''}`;
  const nameIssue = name && !NAME_RE.test(name) ? 'Capital letters, digits and _ — starting with a letter: D1_TOKEN' : null;
  const moduleIssue = module.trim() && !MODULE_RE.test(module.trim()) ? 'A tile is named as its folder: booking' : null;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name || !value || nameIssue || moduleIssue) return;
    if (await change('PUT', { scope, name, value, secret })) {
      setName('');
      setValue('');
      setModule('');
    }
  };
  const namespaces = [own, ...distributions.map((d) => d.namespace).filter((n) => n !== own)];
  const secrets = list.state === 'ready' ? list.secrets : [];

  return (
    <section className="cab-settings__section cab-secrets"
             data-test-id="site-secrets"
             aria-busy={busy || list.state === 'loading'}>
      <h2 className="cab-settings__title">{list.state === 'ready' ? `Secrets · ${secrets.length}` : 'Secrets'}</h2>
      <p className="cab-settings__text">Values the site&apos;s server code asks for by name — a database token, a mail key. A secret is sealed when it is saved and never shown again, not even to you: to change one, set it anew under the same name. A plain setting is shown as it is.</p>
      {list.state === 'failed' ? <p className="cab-secrets__problem"
                                    role="alert">{`The secrets could not be loaded — ${list.message}`}</p> : null}
      {list.state === 'ready' && secrets.length ? (
        <ul className="cab-secrets__list">
          {secrets.map((s) => (
            <li key={`${s.scope} ${s.name}`}
                className="cab-secrets__item"
                data-test-id="site-secret"
                data-scope={s.scope}
                data-name={s.name}>
              <span className="cab-secrets__name">{s.name}</span>
              <span className="cab-chip"
                    title={s.scope}>{scopeWords(s.scope, own)}</span>
              <span className="cab-secrets__value">
                {s.secret ? <span className="cab-secrets__sealed">sealed</span> : <code>{s.value}</code>}
                <span className="cab-secrets__when">{`set ${day(s.updatedAt)}`}</span>
              </span>
              <button type="button"
                      className="cab-button cab-secrets__remove"
                      data-test-id="site-secret-remove"
                      disabled={busy}
                      onClick={() => void change('DELETE', { scope: s.scope, name: s.name })}>Remove</button>
            </li>
          ))}
        </ul>
      ) : null}
      {list.state === 'ready' && !secrets.length ? <p className="cab-quiet">Nothing is set yet.</p> : null}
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
        <div className="cab-secrets__row">
          <label className="cab-secrets__field">
            <span>Given to</span>
            <select className="cab-secrets__input"
                    data-test-id="site-secret-scope"
                    value={namespace}
                    disabled={busy}
                    onChange={(e) => setNamespace(e.target.value)}>
              {namespaces.map((n) => <option key={n}
                                             value={n}>{n === own ? `this site's code (${own})` : n}</option>)}
              <option value="/">every tile palette — the platform&apos;s too</option>
            </select>
          </label>
          {namespace !== '/' ? (
            <label className="cab-secrets__field">
              <span>Only the tile (optional)</span>
              <input className="cab-secrets__input cab-secrets__input--mono"
                     data-test-id="site-secret-module"
                     value={module}
                     disabled={busy}
                     placeholder="booking"
                     autoComplete="off"
                     spellCheck={false}
                     onChange={(e) => setModule(e.target.value)} />
            </label>
          ) : null}
        </div>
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
                  disabled={busy || !name || !value || Boolean(nameIssue) || Boolean(moduleIssue)}>{busy ? 'Saving…' : 'Save'}</button>
          <span className="cab-secrets__hint">{nameIssue ?? moduleIssue ?? `Given to ${scopeWords(scope, own)} · ${scope}`}</span>
        </div>
      </form>
      {problem ? <p className="cab-secrets__problem"
                    role="alert">{problem}</p> : null}
    </section>
  );
}
