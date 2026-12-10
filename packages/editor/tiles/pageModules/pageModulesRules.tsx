// Version-pinning rules editor section inside the PageModules tool.
import type { IEditingState } from '@mosetta/content';
import { FormEvent, ReactElement, useMemo, useState } from 'react';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import type { ICanvasToolContext } from '../canvas/canvasTools';
import { BUILT_IN_RULES, ServedPageRules } from './servedPage';
import type { ICatalogItem, IVersionRule } from './servedPage';
import { TreeRow } from './pageModulesTree';
import type { IPageModulesTreeContext } from './pageModulesTree';

function RuleAddForm({ specifiers, catalog, onAdd }: {
  readonly specifiers: readonly string[];
  readonly catalog: readonly ICatalogItem[];
  readonly onAdd: (name: string, rule: IVersionRule) => void;
}): ReactElement {
  const [key, setKey] = useState('');
  const [mode, setMode] = useState<'highest' | 'exact'>('highest');
  const [version, setVersion] = useState('');
  const [error, setError] = useState<string | null>(null);
  const wildcard = key.trim().endsWith('/*');
  const versions = useMemo(
    () => (key.trim() && !wildcard ? ServedPageRules.versionsOf(catalog, key.trim()) : []),
    [catalog, key, wildcard],
  );

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
    const name = key.trim();
    if (!name) {
      setError('Name a package — @scope/name, or @scope/* for all of a scope');
      return;
    }
    const exact = mode === 'exact' && !wildcard;
    const picked = version || versions[0];
    if (exact && !picked) {
      setError(`No tile host holds a version of ${name}`);
      return;
    }
    onAdd(name, { singleton: true, version: exact ? picked : 'highest' });
    setKey('');
    setVersion('');
    setError(null);
  };

  return (
    <form className="page-modules__add"
          data-test-id="page-modules-rule-add"
          onSubmit={handleSubmit}>
      <input className="page-modules__input"
             data-test-id="page-modules-rule-key"
             list="page-modules-specifiers"
             placeholder="@mosetta/di or @scope/*"
             value={key}
             aria-label="Package"
             onChange={(event) => {
               setKey(event.target.value);
               setVersion('');
               setError(null);
             }} />
      <datalist id="page-modules-specifiers">
        {specifiers.map((name) => (
          <option key={name}
                  value={name} />
        ))}
      </datalist>
      <Select className="page-modules__input"
              testId="page-modules-rule-mode"
              value={wildcard ? 'highest' : mode}
              disabled={wildcard}
              ariaLabel="Which version"
              options={[
                { value: 'highest', label: 'one copy, the newest asked' },
                { value: 'exact', label: 'one copy, exactly' },
              ]}
              onChange={(next) => setMode(next === 'exact' ? 'exact' : 'highest')} />
      {mode === 'exact' && !wildcard ? (
        <Select className="page-modules__input"
                testId="page-modules-rule-version"
                value={version || versions[0] || ''}
                ariaLabel="Version"
                searchable={versions.length > 5}
                options={versions.length
                  ? versions.map((v) => ({ value: v, label: v }))
                  : [{ value: '', label: 'no versions known' }]}
                onChange={setVersion} />
      ) : null}
      <button type="submit"
              className="page-modules__button"
              data-test-id="page-modules-rule-submit">
        Add rule
      </button>
      {error ? (
        <span className="page-modules__error"
              role="alert">{error}</span>
      ) : null}
    </form>
  );
}

export function PageModulesRules({ tool, state, catalog, specifiers, tree }: {
  readonly tool: ICanvasToolContext;
  readonly state: IEditingState;
  readonly catalog: readonly ICatalogItem[];
  readonly specifiers: readonly string[];
  readonly tree: IPageModulesTreeContext;
}): ReactElement {
  const doc = state.doc;
  const own = ServedPageRules.pageRulesOf(doc?.settings);
  const editable = state.revision == null && doc !== null;
  const setRule = (name: string, rule: IVersionRule | null): void => {
    if (!doc) return;
    tool.session.updateNodeSettings(doc.id, ServedPageRules.withRule(doc.settings, name, rule));
  };
  const count = Object.keys(own).length;

  return (
    <section className="page-modules__section"
             data-test-id="page-modules-rules">
      <TreeRow depth={0}
               open={tree.isOpen('rules')}
               onToggle={() => tree.toggle('rules')}
               name="Rules"
               meta={`which version of a package the page runs\u00A0· built in${count ? ` + ${count} of this page` : ''}`}>
        <div className="page-modules__rules">
          {Object.entries(BUILT_IN_RULES).map(([name, rule]) => (
            <div key={name}
                 className="page-modules__rule"
                 data-test-id="page-modules-rule"
                 data-rule={name}
                 data-built-in>
              <code className="page-modules__key">{name}</code>
              <span className="page-modules__rule-text">{ServedPageRules.describeRule(rule)}</span>
              <span className="page-modules__tag">built in</span>
            </div>
          ))}
          {Object.entries(own).map(([name, rule]) => (
            <div key={name}
                 className="page-modules__rule"
                 data-test-id="page-modules-rule"
                 data-rule={name}>
              <code className="page-modules__key">{name}</code>
              <span className="page-modules__rule-text">{ServedPageRules.describeRule(rule)}</span>
              {editable ? (
                <button type="button"
                        className="page-modules__link"
                        data-test-id="page-modules-rule-remove"
                        onClick={() => setRule(name, null)}>
                  Remove
                </button>
              ) : <span className="page-modules__tag page-modules__tag--quiet">this page</span>}
            </div>
          ))}
          {editable ? (
            <RuleAddForm specifiers={specifiers}
                         catalog={catalog}
                         onAdd={(name, rule) => setRule(name, rule)} />
          ) : (
            <p className="page-modules__note">A published revision — make a draft of it to change its rules.</p>
          )}
        </div>
      </TreeRow>
    </section>
  );
}
