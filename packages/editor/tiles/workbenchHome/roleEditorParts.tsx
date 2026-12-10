// Sub-panels of the role editor page: details, capabilities, and effective preview.
import type { ReactElement } from 'react';
import { Link } from '@mosetta/react';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import type { IPermissionScope } from '@mosetta/server-action/access';
import { SettingsGearIcon, TrashIcon } from '../content/workbenchIcons';
import { SitePeopleModel } from './peopleModel';
import type { IPermissionShown, ISitePeople, ISiteRole } from './peopleModel';

export function capabilityLabelOf(list: ISitePeople, one: IPermissionScope): string {
  const operation = SitePeopleModel.resolveOperation(one.permission, list.permissions);
  const opTitle = one.permission === '*' ? 'Everything' : operation?.title ?? 'Unavailable operation';
  const scopeTitle = operation?.target === 'project'
    ? 'Entire project'
    : one.scopeId === '*' ? 'All current and future scopes' : list.scopes.find((item) => item.id === one.scopeId)?.title ?? 'Unavailable scope';
  return `${opTitle}\u00A0·\u00A0${scopeTitle}`;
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
              <Select className="wb-input"
                      ariaLabel="Operation"
                      searchable
                      value={permission}
                      disabled={disabled}
                      options={list.permissions.map((one) => ({ value: one.name, label: one.title }))}
                      onChange={onPermission} />
            </label>
            <label className="wb-access__field">
              Scope
              <Select className="wb-input"
                      ariaLabel="Capability scope"
                      searchable
                      value={scopeId}
                      disabled={disabled || definition?.target === 'project'}
                      options={[
                        ...list.scopes.map((one) => ({ value: one.id, label: one.title })),
                        { value: '*', label: definition?.target === 'project' ? 'Entire project' : 'All current and future scopes' },
                      ]}
                      onChange={onScope} />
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

export function RolesTable({ data, href, busy, onAskDelete }: {
  data: ISitePeople;
  href: (section: 'people' | 'roles', id?: string) => string;
  busy: boolean;
  onAskDelete: (role: ISiteRole) => void;
}): ReactElement {
  return (
    <div className="wb-table-wrap">
      <table className="wb-data-table"
             aria-label="Project roles"
             data-test-id="roles-table">
        <thead>
          <tr>
            <th style={{ width: '28%' }}>Role</th>
            <th>Access</th>
            <th className="wb-data-table__col-actions">Actions</th>
          </tr>
        </thead>
        <tbody>
          {data.roles.map((role) => {
            const summary = SitePeopleModel.roleSummary({ role, scopes: data.scopes, roles: data.roles, permissions: data.permissions });
            const actionLabel = data.manage && !role.protected ? 'Settings' : 'Details';
            return (
              <tr key={role.id}
                  data-test-id="role-row"
                  data-role-id={role.id}>
                <td>
                  <div className="wb-table__primary">
                    <Link className="wb-table__title"
                          href={href('roles', role.id)}>{role.title}</Link>
                    {role.protected ? <span className="wb-pill">System</span> : null}
                  </div>
                </td>
                <td>
                  <span className="wb-table__ellipsis"
                        title={summary}>{summary}</span>
                </td>
                <td className="wb-data-table__col-actions">
                  <div className="wb-row-actions">
                    <Link className="wb-icon-btn"
                          href={href('roles', role.id)}
                          aria-label={`${actionLabel} for ${role.title}`}
                          title={actionLabel}
                          data-test-id="role-settings">
                      <SettingsGearIcon />
                    </Link>
                    {data.manage && !role.protected ? (
                      <button type="button"
                              className="wb-icon-btn wb-icon-btn--danger"
                              aria-label={`Delete ${role.title}`}
                              title={`Delete ${role.title}`}
                              disabled={busy}
                              data-test-id="role-delete"
                              onClick={() => onAskDelete(role)}>
                        <TrashIcon />
                      </button>
                    ) : null}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
