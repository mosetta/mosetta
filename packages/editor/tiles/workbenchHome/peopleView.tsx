import { InvitationsView } from './invitationsView';
import { useState } from 'react';
import { Link } from '@mosetta/react';
import { heldRoleLabel, roleSummary } from './peopleModel';
import type { ISitePeople } from './peopleModel';
import { useMembers, useMembersAddress } from './membersState';
import { MemberChangeProblem, useMemberChange } from './memberChanges';
import '../content/workbenchPage.css';

export function PeopleView() {
  const state = useMembers();
  const href = useMembersAddress();
  return <section className="wb-page"
                  data-test-id="workbench-people">
    <header className="wb-page__header"><div><h1 className="wb-page__heading">People</h1>
      <p className="wb-page__intro">People receive whole roles. Each role defines its operations and scopes.</p></div></header>
    {state.problem ? <p className="wb-problem"
                        role="alert">{state.problem}</p> : null}
    {!state.data && !state.problem ? <p className="wb-note">Loading people…</p> : null}
    {state.data ? <InvitationsView people={state.data}
                                   reloadPeople={state.reload} /> : null}
    <ul className="wb-cards">{state.data?.people.map((person) => <li className="wb-card"
                                                                     key={person.id}
                                                                     data-test-id="person-card">
      <div className="wb-card__top"><Link className="wb-card__title"
                                          href={href('people', person.id)}>{person.login}</Link></div>
      <ul>{person.grants.map((held) => <li key={held.roleId}><Link href={href('roles', held.roleId)}>{heldRoleLabel(held, state.data!.roles)}</Link></li>)}</ul>
      <div className="wb-card__foot"><Link className="wb-button"
                                           href={href('people', person.id)}>{state.data?.assign ? 'Manage roles' : 'View roles'}</Link></div>
    </li>)}</ul>
  </section>;
}

function PersonRoles({ initial, personId, change, reload }: {
  initial: ISitePeople; personId: string; change: ReturnType<typeof useMembers>['change']; reload: ReturnType<typeof useMembers>['reload'];
}) {
  const [list, setList] = useState(initial);
  const person = list.people.find((one) => one.id === personId);
  const [selected, setSelected] = useState('');
  const [removing, setRemoving] = useState(false);
  const mutation = useMemberChange(change);
  const href = useMembersAddress();
  const refresh = async () => {
    const next = await reload();
    if (next) setList(next);
    setSelected('');
    setRemoving(false);
  };
  const assignable = list.roles.filter((role) => !person?.grants.some((held) => held.roleId === role.id));
  const apply = async (command: Parameters<typeof change>[1]) => {
    const next = await mutation.send(list.revision, command);
    if (next) {
      setList(next); setSelected(''); setRemoving(false);
    }
  };
  return <section className="wb-page wb-page--narrow"
                  data-test-id="workbench-person"
                  aria-busy={mutation.busy}
                  data-frozen={mutation.busy || undefined}>
    <Link className="wb-back"
          href={href('people')}>People</Link>
    <header className="wb-page__header"><div><h1 className="wb-page__heading">{person?.login ?? 'Participant'}</h1>
      <p className="wb-page__intro">Roles grant their complete set of capabilities. There is no scope override on an assignment.</p></div></header>
    <MemberChangeProblem mutation={mutation}
                         list={list}
                         reload={refresh} />
    {!person ? <p className="wb-note">This person no longer participates in the project.</p> : <>
      <ul className="wb-cards">{person.grants.map((held) => <li className="wb-card"
                                                                key={held.roleId}>
        <div className="wb-card__top"><Link className="wb-card__title"
                                            href={href('roles', held.roleId)}>{heldRoleLabel(held, list.roles)}</Link></div>
        <p className="wb-card__lead">{list.roles.find((one) => one.id === held.roleId) ? roleSummary(list.roles.find((one) => one.id === held.roleId)!, list.scopes, list.roles) : 'This role is unavailable.'}</p>
        {list.assign ? <div className="wb-card__foot"><button type="button"
                                                              className="wb-button"
                                                              disabled={mutation.stale || mutation.busy}
                                                              onClick={() => void apply({ do: 'revoke', userId: personId, roleId: held.roleId })}>Revoke role</button></div> : null}
      </li>)}</ul>
      {list.assign ? <form className="wb-panel"
                           onSubmit={(event) => {
                             event.preventDefault(); if (selected) void apply({ do: 'assign', userId: personId, roleId: selected });
                           }}>
        <label>Role<select className="wb-input"
                           value={selected}
                           disabled={mutation.stale || mutation.busy}
                           aria-label="Role to assign"
                           onChange={(event) => setSelected(event.target.value)}>
          <option value="">Choose a role</option>{assignable.map((role) => <option key={role.id}
                                                                                   value={role.id}>{role.title}</option>)}
        </select></label>
        <button type="submit"
                className="wb-button wb-button--main"
                disabled={!selected || mutation.stale || mutation.busy}>Assign role</button>
      </form> : <p className="wb-note">Your roles allow viewing these assignments.</p>}
      {list.assign && !removing ? <button type="button"
                                          className="wb-button"
                                          disabled={mutation.stale || mutation.busy}
                                          onClick={() => setRemoving(true)}>Remove from project</button> : null}
      {removing ? <div className="wb-panel"><p>Remove all project roles from {person.login}?</p><div className="wb-actions">
        <button type="button"
                className="wb-button"
                disabled={mutation.stale || mutation.busy}
                onClick={() => void apply({ do: 'remove-member', userId: personId })}>Remove person</button>
        <button type="button"
                className="wb-button"
                disabled={mutation.busy}
                onClick={() => setRemoving(false)}>Cancel</button>
      </div></div> : null}
    </>}
  </section>;
}

export function PersonPage({ id }: { id: string }) {
  const state = useMembers();
  if (!state.data) return <section className="wb-page"><p className={state.problem ? 'wb-problem' : 'wb-note'}
                                                          role={state.problem ? 'alert' : 'status'}>{state.problem ?? 'Loading person…'}</p></section>;
  return <PersonRoles key={id}
                      initial={state.data}
                      personId={id}
                      change={state.change}
                      reload={state.reload} />;
}
