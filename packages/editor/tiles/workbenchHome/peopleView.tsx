/**
 * @ui-surface workbench.people — Project members, invitations, role assignments, and member removal
 * @ui-case workbench.people.invites-rbac-and-removal [browser] — Owner invites member, member enforces scoped RBAC boundaries, and owner changes roles or removes member
 */
import { useState } from 'react';
import type { ReactElement } from 'react';
import { Link } from '@mosetta/react';
import { Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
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
    {!data && !problem ? <p className="wb-note"
                            role="status">Loading people…</p> : null}
    {data ? <>
      {data.people.length ? <ul className="wb-access__rows"
                                aria-label="Project members">{data.people.map((person) => (
          <li className="wb-access__row wb-access__row--person"
              key={person.id}
              data-test-id="person-card">
            <div className="wb-access__identity">
              <PersonAvatar login={person.login} />
              <Link className="wb-card__title"
                    href={href('people', person.id)}>{person.login}</Link>
            </div>
            {person.grants.length ? <ul className="wb-access__roles"
                                        aria-label="Assigned roles">{person.grants.map((held) => <li key={held.roleId}>
                <Link className="wb-chip wb-chip--role"
                      href={href('roles', held.roleId)}>{SitePeopleModel.heldRoleLabel(held, data.roles)}</Link>
              </li>)}</ul>
              : <span className="wb-access__note">No roles assigned</span>}
            <Link className="wb-button"
                  href={href('people', person.id)}>{data.assign ? 'Manage roles' : 'View roles'}</Link>
          </li>
        ))}</ul> : <div className="wb-empty"><p>No project members to show.</p></div>}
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
                          className="wb-button wb-access__danger-link"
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

function RemovePersonSection({ login, removing, busy, disabled, onAsk, onCancel, onConfirm }: {
  login: string;
  removing: boolean;
  busy: boolean;
  disabled: boolean;
  onAsk: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}): ReactElement {
  return (
    <div className="wb-access__danger">
      {removing ? (
        <div className="wb-panel wb-access__danger-panel">
          <h2 className="wb-panel__title">Remove from project</h2>
          <p className="wb-access__note">Remove all project roles from {login}?</p>
          <div className="wb-actions">
            <button type="button"
                    className="wb-button wb-button--danger"
                    disabled={disabled}
                    onClick={onConfirm}>Remove person</button>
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
                onClick={onAsk}>Remove from project</button>
      )}
    </div>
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
    if (next) {
      setList(next);
      setSelected('');
      setRemoving(false);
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
            <RemovePersonSection login={person.login}
                                 removing={removing}
                                 busy={mutation.busy}
                                 disabled={disabled}
                                 onAsk={() => setRemoving(true)}
                                 onCancel={() => setRemoving(false)}
                                 onConfirm={() => void apply({ do: 'remove-member', userId: personId })} />
          ) : null}
        </>
      )}
    </section>
  );
}

export function PersonPage({ id }: { id: string }): ReactElement {
  const state = useMembers();
  if (!state.data) return <section className="wb-page wb-access">
    <p className={state.problem ? 'wb-problem' : 'wb-note'}
       role={state.problem ? 'alert' : 'status'}>{state.problem ?? 'Loading person…'}</p>
  </section>;
  return <PersonRoles key={id}
                      initial={state.data}
                      personId={id}
                      change={state.change}
                      reload={state.reload} />;
}
