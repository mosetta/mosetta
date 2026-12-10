/**
 * @ui-surface workbench.people — Project members, invitations, role assignments, and member removal
 * @ui-case workbench.people.invites-rbac-and-removal [browser] — Owner invites member, member enforces scoped RBAC boundaries, and owner changes roles or removes member
 */
import { useState } from 'react';
import type { ReactElement } from 'react';
import { Link } from '@mosetta/react';
import { ConfirmDialog, Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import '@mosetta/ui/dialog.css';
import { SettingsGearIcon } from '../content/workbenchIcons';
import { WorkbenchSkeleton } from '../content/workbenchSkeleton';
import { InvitationsView } from './invitationsView';
import { SitePeopleModel } from './peopleModel';
import type { ISitePeople, ISitePerson, ISiteRole, TPeopleChange } from './peopleModel';
import { useMembers, useMembersAddress } from './membersState';
import type { IMembersState } from './membersState';
import { MemberChangeProblem, useMemberChange } from './memberChanges';
import '../content/workbenchPage.css';
import './workbenchAccess.css';

function PersonAvatar({ login }: { login: string }): ReactElement {
  return <span className="wb-access__avatar"
               aria-hidden="true">{Array.from(login.trim())[0]?.toLocaleUpperCase() ?? '•'}</span>;
}

export function PeopleView(): ReactElement {
  const { data, problem, reload } = useMembers();
  const href = useMembersAddress();
  return <section className="wb-page wb-access"
                  data-test-id="workbench-people">
    <header className="wb-page__header"><div><h1 className="wb-page__heading">People</h1>
      <p className="wb-page__intro">See who has access to this project and which roles they hold.</p></div></header>
    {problem ? <p className="wb-problem"
                  role="alert">{problem}</p> : null}
    {!data && !problem ? <WorkbenchSkeleton variant="table"
                                            label="Loading people" /> : null}
    {data ? <>
      {data.people.length ? (
        <div className="wb-table-wrap">
          <table className="wb-data-table"
                 aria-label="Project members"
                 data-test-id="people-table">
            <thead>
              <tr>
                <th style={{ width: '32%' }}>Member</th>
                <th>Roles</th>
                <th className="wb-data-table__col-actions">Actions</th>
              </tr>
            </thead>
            <tbody>
              {data.people.map((person) => {
                const actionLabel = data.assign ? 'Manage roles' : 'View roles';
                return (
                  <tr key={person.id}
                      data-test-id="person-row">
                    <td>
                      <div className="wb-access__identity">
                        <PersonAvatar login={person.login} />
                        <Link className="wb-table__title"
                              href={href('people', person.id)}>{person.login}</Link>
                      </div>
                    </td>
                    <td>
                      {person.grants.length ? (
                        <ul className="wb-access__roles"
                            aria-label="Assigned roles">
                          {person.grants.map((held) => (
                            <li key={held.roleId}>
                              <Link className="wb-chip wb-chip--role"
                                    href={href('roles', held.roleId)}>{SitePeopleModel.heldRoleLabel(held, data.roles)}</Link>
                            </li>
                          ))}
                        </ul>
                      ) : <span className="wb-access__note">No roles assigned</span>}
                    </td>
                    <td className="wb-data-table__col-actions">
                      <div className="wb-row-actions">
                        <Link className="wb-icon-btn"
                              href={href('people', person.id)}
                              aria-label={`${actionLabel} for ${person.login}`}
                              title={actionLabel}
                              data-test-id="person-manage">
                          <SettingsGearIcon />
                        </Link>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : <div className="wb-empty"><p>No project members to show.</p></div>}
      <InvitationsView people={data}
                       reloadPeople={reload} />
    </> : null}
  </section>;
}

function AssignedRolesSection({ list, person, disabled, href, onRevoke }: {
  list: ISitePeople;
  person: ISitePerson;
  disabled: boolean;
  href: (section: 'people' | 'roles', id?: string) => string;
  onRevoke: (roleId: string) => void;
}): ReactElement {
  return (
    <section className="wb-section">
      <h2 className="wb-panel__title">Assigned roles</h2>
      {person.grants.length ? (
        <ul className="wb-access__rows">
          {person.grants.map((held) => {
            const role = list.roles.find((one) => one.id === held.roleId);
            const summary = role
              ? SitePeopleModel.roleSummary({ role, scopes: list.scopes, roles: list.roles, permissions: list.permissions })
              : 'This role is unavailable.';
            return (
              <li className="wb-access__row"
                  key={held.roleId}>
                <div className="wb-access__row-body">
                  <Link className="wb-card__title"
                        href={href('roles', held.roleId)}>{SitePeopleModel.heldRoleLabel(held, list.roles)}</Link>
                  <p className="wb-card__lead">{summary}</p>
                </div>
                {list.assign ? (
                  <button type="button"
                          className="wb-button wb-button--danger-muted"
                          disabled={disabled}
                          onClick={() => onRevoke(held.roleId)}>Revoke role</button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : <div className="wb-empty"><p>No roles assigned.</p></div>}
    </section>
  );
}

function AssignRoleSection({ assignable, selected, disabled, onSelect, onAssign }: {
  assignable: readonly ISiteRole[];
  selected: string;
  disabled: boolean;
  onSelect: (roleId: string) => void;
  onAssign: () => void;
}): ReactElement {
  return (
    <section className="wb-panel wb-section">
      <h2 className="wb-panel__title">Assign a role</h2>
      {assignable.length ? (
        <form className="wb-access__inline-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (selected) onAssign();
              }}>
          <label className="wb-access__field">
            Role
            <Select className="wb-input"
                    value={selected}
                    disabled={disabled}
                    ariaLabel="Role to assign"
                    searchable={assignable.length > 5}
                    options={[
                      { value: '', label: 'Choose a role' },
                      ...assignable.map((role) => ({ value: role.id, label: role.title })),
                    ]}
                    onChange={onSelect} />
          </label>
          <button type="submit"
                  className="wb-button wb-button--main"
                  disabled={!selected || disabled}>Assign role</button>
        </form>
      ) : <p className="wb-access__note">This person already holds all available roles.</p>}
    </section>
  );
}

function PersonRoles({ initial, personId, change, reload }: {
  initial: ISitePeople; personId: string; change: IMembersState['change']; reload: IMembersState['reload'];
}): ReactElement {
  const [list, setList] = useState(initial);
  const person = list.people.find((one) => one.id === personId);
  const [selected, setSelected] = useState('');
  const [removing, setRemoving] = useState(false);
  const mutation = useMemberChange(change);
  const href = useMembersAddress();
  const disabled = mutation.stale || mutation.busy;
  const refresh = async (): Promise<void> => {
    const next = await reload();
    if (next) setList(next);
    setSelected('');
    setRemoving(false);
  };
  const assignable = list.roles.filter((role) => !person?.grants.some((held) => held.roleId === role.id));
  const apply = async (command: TPeopleChange): Promise<void> => {
    const next = await mutation.send(list.revision, command);
    setRemoving(false);
    if (next) {
      setList(next);
      setSelected('');
    }
  };
  return (
    <section className="wb-page wb-page--narrow wb-access"
             data-test-id="workbench-person"
             aria-busy={mutation.busy}
             data-frozen={mutation.busy || undefined}>
      <Link className="wb-back"
            href={href('people')}>People</Link>
      <header className="wb-page__header">
        <div className="wb-access__identity">
          {person ? <PersonAvatar login={person.login} /> : null}
          <div>
            <h1 className="wb-page__heading">{person?.login ?? 'Participant'}</h1>
            <p className="wb-page__intro">Each assigned role grants all of its capabilities.</p>
          </div>
        </div>
      </header>
      <MemberChangeProblem mutation={mutation}
                           list={list}
                           reload={refresh} />
      {!person ? <div className="wb-empty"><p>This person no longer participates in the project.</p></div> : (
        <>
          <AssignedRolesSection list={list}
                                person={person}
                                disabled={disabled}
                                href={href}
                                onRevoke={(roleId) => void apply({ do: 'revoke', userId: personId, roleId })} />
          {list.assign ? (
            <AssignRoleSection assignable={assignable}
                               selected={selected}
                               disabled={disabled}
                               onSelect={setSelected}
                               onAssign={() => void apply({ do: 'assign', userId: personId, roleId: selected })} />
          ) : <p className="wb-note">You can view these role assignments.</p>}
          {list.assign ? (
            <div className="wb-form-footer">
              <button type="button"
                      className="wb-button wb-button--danger-muted"
                      disabled={disabled}
                      onClick={() => setRemoving(true)}>Remove from project</button>
            </div>
          ) : null}
          <ConfirmDialog open={removing}
                         title={`Remove ${person.login} from project?`}
                         description={`Remove all project roles from ${person.login}? They will immediately lose access to this project.`}
                         confirmLabel="Remove person"
                         tone="danger"
                         busy={mutation.busy}
                         testId="person-remove-dialog"
                         onConfirm={() => void apply({ do: 'remove-member', userId: personId })}
                         onCancel={() => {
                           if (!mutation.busy) setRemoving(false);
                         }} />
        </>
      )}
    </section>
  );
}

export function PersonPage({ id }: { id: string }): ReactElement {
  const state = useMembers();
  if (!state.data) {
    return (
      <section className="wb-page wb-page--narrow wb-access">
        {state.problem
          ? <p className="wb-problem"
               role="alert">{state.problem}</p>
          : <WorkbenchSkeleton variant="form"
                               label="Loading person" />}
      </section>
    );
  }
  return <PersonRoles key={id}
                      initial={state.data}
                      personId={id}
                      change={state.change}
                      reload={state.reload} />;
}
