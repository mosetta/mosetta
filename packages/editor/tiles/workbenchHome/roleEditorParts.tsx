// Sub-panels of the role editor page: details, capabilities, effective preview, and deletion.
import type { ReactElement } from 'react';
import { Link } from '@mosetta/react';
import type { IPermissionScope } from '@mosetta/server-action/access';
import type { IPermissionShown, ISitePeople, ISiteRole } from './peopleModel';

export function capabilityLabelOf(list: ISitePeople, one: IPermissionScope): string {
  const operation = list.permissions.find((item) => item.name === one.permission);
  const opTitle = one.permission === '*' ? 'Everything' : operation?.title ?? 'Unavailable operation';
  const scopeTitle = operation?.target === 'project'
    ? 'Entire project'
    : one.scopeId === '*' ? 'All current and future scopes' : list.scopes.find((item) => item.id === one.scopeId)?.title ?? 'Unavailable scope';
  return `${opTitle} · ${scopeTitle}`;
}

export function RoleDetailsPanel({ title, includes, includeOptions, list, permitted, disabled, href, onTitle, onToggleInclude }: {
  title: string;
  includes: readonly string[];
  includeOptions: readonly ISiteRole[];
  list: ISitePeople;
  permitted: boolean;
  disabled: boolean;
  href: (section: 'people' | 'roles', id?: string) => string;
  onTitle: (value: string) => void;
  onToggleInclude: (roleId: string) => void;
}): ReactElement {
  return (
    <section className="wb-panel">
      <h2 className="wb-panel__title">Role details</h2>
      <label className="wb-access__field">
        Title
        <input className="wb-input"
               aria-label="Role title"
               required
               maxLength={80}
               value={title}
               disabled={disabled}
               onChange={(event) => onTitle(event.target.value)} />
      </label>
      {permitted ? (
        <fieldset className="wb-access__group"
                  disabled={disabled}>
          <legend>Include whole roles</legend>
          {includeOptions.length ? (
            <div className="wb-access__choices">
              {includeOptions.map((role) => (
                <label className="wb-access__option"
                       key={role.id}>
                  <input type="checkbox"
                         checked={includes.includes(role.id)}
                         onChange={() => onToggleInclude(role.id)} />
                  {role.title}
                </label>
              ))}
            </div>
          ) : <p className="wb-access__note">There are no other roles to include.</p>}
        </fieldset>
      ) : includes.length ? (
        <ul className="wb-access__roles"
            aria-label="Included roles">
          {includes.map((roleId) => (
            <li key={roleId}>
              <Link className="wb-chip wb-chip--role"
                    href={href('roles', roleId)}>{list.roles.find((role) => role.id === roleId)?.title ?? roleId}</Link>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export function RoleCapabilitiesPanel({ list, allowances, permission, scopeId, definition, permitted, disabled, alreadyAdded, onPermission, onScope, onAdd, onRemove }: {
  list: ISitePeople;
  allowances: readonly IPermissionScope[];
  permission: string;
  scopeId: string;
  definition: IPermissionShown | undefined;
  permitted: boolean;
  disabled: boolean;
  alreadyAdded: boolean;
  onPermission: (value: string) => void;
  onScope: (value: string) => void;
  onAdd: () => void;
  onRemove: (index: number) => void;
}): ReactElement | null {
  if (!permitted && !allowances.length) return null;
  return (
    <section className="wb-panel">
      <h2 className="wb-panel__title">Capabilities</h2>
      {permitted ? (
        <>
          <div className="wb-access__fields">
            <label className="wb-access__field">
              Operation
              <select className="wb-input"
                      aria-label="Operation"
                      value={permission}
                      disabled={disabled}
                      onChange={(event) => onPermission(event.target.value)}>
                {list.permissions.map((one) => (
                  <option key={one.name}
                          value={one.name}>{one.title}</option>
                ))}
              </select>
            </label>
            <label className="wb-access__field">
              Scope
              <select className="wb-input"
                      aria-label="Capability scope"
                      value={scopeId}
                      disabled={disabled || definition?.target === 'project'}
                      onChange={(event) => onScope(event.target.value)}>
                {list.scopes.map((one) => (
                  <option key={one.id}
                          value={one.id}>{one.title}</option>
                ))}
                <option value="*">{definition?.target === 'project' ? 'Entire project' : 'All current and future scopes'}</option>
              </select>
            </label>
            {definition?.about ? <p className="wb-access__note">{definition.about}</p> : null}
          </div>
          <button type="button"
                  className="wb-button"
                  disabled={disabled || !definition || alreadyAdded}
                  onClick={onAdd}>Add capability</button>
        </>
      ) : null}
      {allowances.length ? (
        <ul className="wb-access__rows">
          {allowances.map((one, index) => {
            const text = capabilityLabelOf(list, one);
            return (
              <li className="wb-access__row"
                  key={`${one.permission}:${one.scopeId}`}>
                <span>{text}</span>
                {permitted ? (
                  <button type="button"
                          className="wb-button wb-access__danger-link"
                          aria-label={`Remove ${text}`}
                          disabled={disabled}
                          onClick={() => onRemove(index)}>Remove</button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

export function RoleEffectivePanel({ list, effective, invalid, creating, hasTitle }: {
  list: ISitePeople;
  effective: readonly IPermissionScope[];
  invalid: boolean;
  creating: boolean;
  hasTitle: boolean;
}): ReactElement {
  return (
    <section className="wb-panel"
             aria-live="polite">
      <h2 className="wb-panel__title">Resulting capabilities</h2>
      {invalid ? (
        <p className="wb-access__note">
          {creating && !hasTitle
            ? 'Name the role to preview its capabilities.'
            : 'Use a title, known operations and scopes, and roles without circular inclusions.'}
        </p>
      ) : effective.length ? (
        <ul className="wb-access__summary">
          {effective.map((one) => (
            <li key={`${one.permission}:${one.scopeId}`}>{capabilityLabelOf(list, one)}</li>
          ))}
        </ul>
      ) : <p className="wb-access__note">This role grants no capabilities.</p>}
    </section>
  );
}

export function RoleDeleteDanger({ title, deleting, disabled, busy, onAsk, onCancel, onDelete }: {
  title: string | undefined;
  deleting: boolean;
  disabled: boolean;
  busy: boolean;
  onAsk: () => void;
  onCancel: () => void;
  onDelete: () => void;
}): ReactElement {
  return (
    <div className="wb-access__danger">
      {deleting ? (
        <div className="wb-panel wb-access__danger-panel">
          <h2 className="wb-panel__title">Delete {title}?</h2>
          <p className="wb-access__note">Remove its assignments, inclusions and active invitations first.</p>
          <div className="wb-actions">
            <button type="button"
                    className="wb-button wb-button--danger"
                    disabled={disabled}
                    onClick={onDelete}>Delete role</button>
            <button type="button"
                    className="wb-button"
                    disabled={busy}
                    onClick={onCancel}>Cancel</button>
          </div>
        </div>
      ) : (
        <button type="button"
                className="wb-button wb-access__danger-link"
                disabled={disabled}
                onClick={onAsk}>Delete role</button>
      )}
    </div>
  );
}
