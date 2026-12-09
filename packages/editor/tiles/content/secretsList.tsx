// Searchable, scope-grouped and flat aligned table list for Workbench Secrets.
import { useMemo, useState } from 'react';
import type { ReactElement } from 'react';
import { SecretsPolicy } from './secretsClient';
import type { IProjectSecret, IScopeSecretGroup } from './secretsClient';
import type { IRotateTarget } from './secretsForm';

interface ISecretRowProps {
  readonly entry: IProjectSecret;
  readonly own: string;
  readonly mode: 'grouped' | 'flat';
  readonly busy: boolean;
  readonly confirming: boolean;
  readonly onStartRemove: () => void;
  readonly onCancelRemove: () => void;
  readonly onConfirmRemove: () => void;
  readonly onRotate: () => void;
}

function SecretRow(props: ISecretRowProps): ReactElement {
  const { entry, own, mode, busy, confirming, onStartRemove, onCancelRemove, onConfirmRemove, onRotate } = props;
  const scopeLabel = SecretsPolicy.scopeWords(entry.scope, own);
  const scopeCell = mode === 'grouped' ? SecretsPolicy.scopeTileLabel(entry.scope) : scopeLabel;

  return (
    <li className="wb-secrets__item"
        data-test-id="site-secret"
        data-scope={entry.scope}
        data-name={entry.name}>
      <div className="wb-secrets__item-main">
        <span className="wb-secrets__cell wb-secrets__name"
              title={entry.name}>{entry.name}</span>
        <span className="wb-secrets__cell wb-secrets__scope">
          <span className="wb-chip"
                title={entry.scope}>{scopeCell}</span>
        </span>
        <span className="wb-secrets__cell wb-secrets__value">
          {entry.secret
            ? <span className="wb-secrets__sealed"
                    data-test-id="site-secret-sealed-badge">sealed</span>
            : <code data-test-id="site-secret-plain-value">{entry.value ?? ''}</code>}
        </span>
        <span className="wb-secrets__cell wb-secrets__when"
              title={entry.updatedBy ? `${entry.updatedAt} · ${entry.updatedBy}` : entry.updatedAt}>
          {SecretsPolicy.formatDay(entry.updatedAt)}
          {entry.updatedBy ? ` · ${entry.updatedBy}` : ''}
        </span>
        <div className="wb-secrets__cell wb-secrets__item-actions">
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

interface ISecretsTableProps {
  readonly items: readonly IProjectSecret[];
  readonly own: string;
  readonly mode: 'grouped' | 'flat';
  readonly busy: boolean;
  readonly pendingKey: string | null;
  readonly testId: string;
  readonly onPendingKey: (key: string | null) => void;
  readonly onRotate: (target: IRotateTarget) => void;
  readonly onRemove: (scope: string, name: string) => Promise<boolean>;
}

function SecretsTable(props: ISecretsTableProps): ReactElement {
  const { items, own, mode, busy, pendingKey, testId, onPendingKey, onRotate, onRemove } = props;
  return (
    <div className="wb-secrets__table">
      <div className="wb-secrets__thead"
           role="row">
        <span>Name</span>
        <span>{mode === 'grouped' ? 'Tile' : 'Scope'}</span>
        <span>Sealed</span>
        <span>Updated at</span>
        <span className="wb-secrets__thead-actions">Actions</span>
      </div>
      <ul className="wb-secrets__list"
          data-test-id={testId}>
        {items.map((entry) => {
          const key = `${entry.scope}\u0000${entry.name}`;
          return (
            <SecretRow key={key}
                       entry={entry}
                       own={own}
                       mode={mode}
                       busy={busy}
                       confirming={pendingKey === key}
                       onStartRemove={() => onPendingKey(key)}
                       onCancelRemove={() => onPendingKey(null)}
                       onConfirmRemove={() => {
                         void onRemove(entry.scope, entry.name).then((ok) => {
                           if (ok) onPendingKey(null);
                         });
                       }}
                       onRotate={() => {
                         onPendingKey(null);
                         onRotate({ scope: entry.scope, name: entry.name, secret: entry.secret });
                       }} />
          );
        })}
      </ul>
    </div>
  );
}

interface ISecretsGroupSectionProps {
  readonly group: IScopeSecretGroup;
  readonly own: string;
  readonly busy: boolean;
  readonly expanded: boolean;
  readonly pendingKey: string | null;
  readonly onToggle: () => void;
  readonly onPendingKey: (key: string | null) => void;
  readonly onRotate: (target: IRotateTarget) => void;
  readonly onRemove: (scope: string, name: string) => Promise<boolean>;
}

function SecretsGroupSection(props: ISecretsGroupSectionProps): ReactElement {
  const { group, own, busy, expanded, pendingKey, onToggle, onPendingKey, onRotate, onRemove } = props;
  return (
    <section className="wb-secrets__group"
             data-test-id="site-secrets-group"
             data-scope-group={group.key}>
      <button type="button"
              className="wb-secrets__group-toggle"
              data-test-id="site-secrets-group-toggle"
              aria-expanded={expanded}
              onClick={onToggle}>
        <span className={`wb-secrets__chevron${expanded ? ' wb-secrets__chevron--open' : ''}`}
              aria-hidden="true">▸</span>
        <span className="wb-secrets__group-label">{group.label}</span>
        <code className="wb-secrets__group-path">{group.scopePath}</code>
        <span className="wb-secrets__group-count">{group.items.length}</span>
      </button>
      {expanded ? (
        <SecretsTable items={group.items}
                      own={own}
                      mode="grouped"
                      busy={busy}
                      pendingKey={pendingKey}
                      testId="site-secrets-list"
                      onPendingKey={onPendingKey}
                      onRotate={onRotate}
                      onRemove={onRemove} />
      ) : null}
    </section>
  );
}

export interface ISecretsListProps {
  readonly secrets: readonly IProjectSecret[];
  readonly own: string;
  readonly busy: boolean;
  readonly onRotate: (target: IRotateTarget) => void;
  readonly onRemove: (scope: string, name: string) => Promise<boolean>;
}

export function SecretsList(props: ISecretsListProps): ReactElement {
  const { secrets, own, busy, onRotate, onRemove } = props;
  const [query, setQuery] = useState('');
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());

  const searching = query.trim().length > 0;
  const filtered = useMemo(
    () => (searching ? SecretsPolicy.filterSecrets(secrets, query, own) : secrets),
    [searching, secrets, query, own],
  );
  const groups = useMemo(
    () => (searching ? [] : SecretsPolicy.groupByScope(secrets, own)),
    [searching, secrets, own],
  );

  const toggleGroup = (key: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  if (!secrets.length) {
    return (
      <div className="wb-empty"
           data-test-id="site-secrets-empty">
        <p>No secrets or server settings are configured for this project yet.</p>
      </div>
    );
  }

  return (
    <div className="wb-secrets__collection">
      <div className="wb-secrets__search-bar">
        <input type="search"
               className="wb-input wb-secrets__search-input"
               data-test-id="site-secrets-search"
               aria-label="Search secrets"
               placeholder="Search secrets by name, scope, or tile…"
               value={query}
               onChange={(e) => setQuery(e.target.value)} />
        {searching ? (
          <button type="button"
                  className="wb-button"
                  data-test-id="site-secrets-search-clear"
                  onClick={() => setQuery('')}>
            Clear
          </button>
        ) : null}
      </div>

      {searching ? (
        filtered.length > 0 ? (
          <div className="wb-secrets__flat"
               data-test-id="site-secrets-flat">
            <SecretsTable items={filtered}
                          own={own}
                          mode="flat"
                          busy={busy}
                          pendingKey={pendingKey}
                          testId="site-secrets-list"
                          onPendingKey={setPendingKey}
                          onRotate={onRotate}
                          onRemove={onRemove} />
          </div>
        ) : (
          <div className="wb-empty"
               data-test-id="site-secrets-no-matches">
            <p>{`No secrets match "${query.trim()}".`}</p>
          </div>
        )
      ) : (
        <div className="wb-secrets__groups"
             data-test-id="site-secrets-groups">
          {groups.map((group) => (
            <SecretsGroupSection key={group.key}
                                 group={group}
                                 own={own}
                                 busy={busy}
                                 expanded={!collapsed.has(group.key)}
                                 pendingKey={pendingKey}
                                 onToggle={() => toggleGroup(group.key)}
                                 onPendingKey={setPendingKey}
                                 onRotate={onRotate}
                                 onRemove={onRemove} />
          ))}
        </div>
      )}
    </div>
  );
}
