import { useState } from 'react';
import { Link, useRouter } from '@mosetta/react';
import { RolePolicy } from '@mosetta/server-action/access';
import type { IPermissionScope } from '@mosetta/server-action/access';
import { NEW_ITEM } from '../workbench/workbenchAddress';
import { roleSummary } from './peopleModel';
import type { ISitePeople, ISiteRole } from './peopleModel';
import { useMembers, useMembersAddress } from './membersState';
import { MemberChangeProblem, useMemberChange } from './memberChanges';
import '../content/workbenchPage.css';

export function RolesView() {
  const state = useMembers();
  const href = useMembersAddress();
  return <section className="wb-page"
                  data-test-id="workbench-roles">
    <header className="wb-page__header"><div><h1 className="wb-page__heading">Roles</h1>
      <p className="wb-page__intro">Each capability pairs an operation with a scope. Roles can include other whole roles.</p></div>
    {state.data?.manage ? <Link className="wb-button wb-button--main"
                                href={href('roles', NEW_ITEM)}>Create role</Link> : null}</header>
    {state.problem ? <p className="wb-problem"
                        role="alert">{state.problem}</p> : null}
    {!state.data && !state.problem ? <p className="wb-note">Loading roles…</p> : null}
    <ul className="wb-cards">{state.data?.roles.map((role) => <li className="wb-card"
                                                                  key={role.id}
                                                                  data-test-id="role-card">
      <div className="wb-card__top"><Link className="wb-card__title"
                                          href={href('roles', role.id)}>{role.title}</Link>
      {role.protected ? <span className="wb-pill">System role</span> : null}</div>
      <p className="wb-card__lead">{roleSummary(role, state.data!.scopes, state.data!.roles)}</p>
      <div className="wb-card__foot"><Link className="wb-button"
                                           href={href('roles', role.id)}>{state.data?.manage && !role.protected ? 'Settings' : 'Details'}</Link></div>
    </li>)}</ul>
  </section>;
}

function RoleEditor({ initial, roleId, change, reload }: {
  initial: ISitePeople; roleId: string; change: ReturnType<typeof useMembers>['change']; reload: ReturnType<typeof useMembers>['reload'];
}) {
  // Background discovery never changes the revision or definition this form is editing.
  const [list, setList] = useState(initial);
  const creating = roleId === NEW_ITEM;
  const original = list.roles.find((role) => role.id === roleId);
  const [id] = useState(() => creating ? `r_${crypto.randomUUID()}` : roleId);
  const [title, setTitle] = useState(original?.title ?? '');
  const [allowances, setAllowances] = useState<readonly IPermissionScope[]>(original?.allowances ?? []);
  const [includes, setIncludes] = useState<readonly string[]>(original?.includes ?? []);
  const [permission, setPermission] = useState(list.permissions[0]?.name ?? '');
  const [scope, setScope] = useState('common');
  const [deleting, setDeleting] = useState(false);
  const [removed, setRemoved] = useState(false);
  const mutation = useMemberChange(change);
  const href = useMembersAddress();
  const router = useRouter();
  const permitted = list.manage && !original?.protected;
  const definition = list.permissions.find((one) => one.name === permission);
  const scopeId = definition?.target === 'project' ? '*' : scope;
  const current: ISiteRole = { projectId: list.projectId, id, title: title.trim(), allowances, includes, protected: original?.protected ?? false };
  const policy = new RolePolicy(list.projectId, [...list.roles.filter((role) => role.id !== id), current], list.scopes.map((one) => one.id), list.permissions);
  const invalid = policy.issues().length > 0;
  const effective = policy.expand([{ roleId: id }]);
  const disabled = !permitted || mutation.busy || mutation.stale;
  const label = (one: IPermissionScope) => {
    const operation = list.permissions.find((item) => item.name === one.permission);
    return `${one.permission === '*' ? 'Everything' : operation?.title ?? 'Unavailable operation'} · ${operation?.target === 'project'
      ? 'Entire project' : one.scopeId === '*' ? 'All current and future scopes' : list.scopes.find((item) => item.id === one.scopeId)?.title ?? 'Unavailable scope'}`;
  };
  const refresh = async () => {
    const next = await reload();
    if (!next) return;
    setList(next);
    const role = next.roles.find((one) => one.id === roleId);
    setTitle(role?.title ?? '');
    setAllowances(role?.allowances ?? []);
    setIncludes(role?.includes ?? []);
    setDeleting(false);
  };
  const navigate = async (to: string) => {
    if (!await router.navigate(to)) window.location.assign(to);
  };
  const save = async () => {
    if (disabled || invalid || removed || !creating && !original) return;
    const next = await mutation.send(list.revision, { do: 'define', role: { projectId: current.projectId, id, title: current.title, allowances, includes } });
    if (next) {
      setList(next); await navigate(href('roles', id));
    }
  };
  const remove = async () => {
    if (disabled || !original || !deleting) return;
    const next = await mutation.send(list.revision, { do: 'delete', roleId });
    if (next) {
      setList(next); setRemoved(true); await navigate(href('roles'));
    }
  };
  return <section className="wb-page wb-page--narrow"
                  data-test-id="workbench-role-page"
                  aria-busy={mutation.busy}
                  data-frozen={mutation.busy || undefined}>
    <Link className="wb-back"
          href={href('roles')}>Roles</Link>
    <header className="wb-page__header"><div><h1 className="wb-page__heading">{creating ? 'Create role' : original?.title ?? 'Role'}</h1>
      <p className="wb-page__intro">Changing a definition changes what everyone holding this role can do.</p></div></header>
    <MemberChangeProblem mutation={mutation}
                         list={list}
                         reload={refresh} />
    {removed ? <p className="wb-note">This role was deleted.</p> : !creating && !original ? <p className="wb-note">This role is unavailable.</p> : <>
      <form className="wb-panel"
            onSubmit={(event) => {
              event.preventDefault(); void save();
            }}>
        <label>Title<input className="wb-input"
                           aria-label="Role title"
                           required
                           maxLength={80}
                           value={title}
                           disabled={disabled}
                           onChange={(event) => setTitle(event.target.value)} /></label>
        <fieldset disabled={disabled}><legend>Include whole roles</legend>
          {list.roles.filter((role) => role.id !== id).map((role) => <label key={role.id}>
            <input type="checkbox"
                   checked={includes.includes(role.id)}
                   onChange={() => setIncludes(includes.includes(role.id)
                     ? includes.filter((one) => one !== role.id) : [...includes, role.id])} />{role.title}
          </label>)}
        </fieldset>
        <fieldset disabled={disabled}><legend>Capabilities</legend>
          <label>Operation<select className="wb-input"
                                  aria-label="Operation"
                                  value={permission}
                                  onChange={(event) => setPermission(event.target.value)}>
            {list.permissions.map((one) => <option key={one.name}
                                                   value={one.name}>{one.title}</option>)}
          </select></label>
          {definition?.about ? <p className="wb-note">{definition.about}</p> : null}
          <label>Scope<select className="wb-input"
                              aria-label="Capability scope"
                              value={scopeId}
                              disabled={disabled || definition?.target === 'project'}
                              onChange={(event) => setScope(event.target.value)}>
            {list.scopes.map((one) => <option key={one.id}
                                              value={one.id}>{one.title}</option>)}
            <option value="*">{definition?.target === 'project' ? 'Entire project' : 'All current and future scopes'}</option>
          </select></label>
          <button type="button"
                  className="wb-button"
                  disabled={disabled || !definition}
                  onClick={() => {
                    if (!allowances.some((one) => one.permission === permission && one.scopeId === scopeId)) setAllowances([...allowances, { permission, scopeId }]);
                  }}>Add capability</button>
          <ul>{allowances.map((one, index) => <li key={`${one.permission}:${one.scopeId}`}>{label(one)}
            <button type="button"
                    className="wb-button"
                    aria-label={`Remove ${label(one)}`}
                    disabled={disabled}
                    onClick={() => setAllowances(allowances.filter((_one, at) => at !== index))}>Remove</button>
          </li>)}</ul>
        </fieldset>
        <div className="wb-panel"><h2>Resulting capabilities</h2>{invalid ? <p className="wb-note">Use a title, known operations and scopes, and roles without circular inclusions.</p>
          : effective.length ? <ul>{effective.map((one) => <li key={`${one.permission}:${one.scopeId}`}>{label(one)}</li>)}</ul> : <p className="wb-note">This role grants no capabilities.</p>}</div>
        {permitted ? <div className="wb-actions"><button type="submit"
                                                         className="wb-button wb-button--main"
                                                         disabled={disabled || invalid}>{mutation.busy ? 'Working…' : 'Save role'}</button></div>
          : <p className="wb-note">{original?.protected ? 'The system Owner role always grants universal access.' : 'Your roles allow viewing this definition.'}</p>}
      </form>
      {!creating && permitted && !deleting ? <button type="button"
                                                     className="wb-button"
                                                     disabled={disabled}
                                                     onClick={() => setDeleting(true)}>Delete role</button> : null}
      {deleting ? <div className="wb-panel"><p>Delete {original?.title}? Remove its assignments, inclusions and active invitations first.</p><div className="wb-actions">
        <button type="button"
                className="wb-button"
                disabled={disabled}
                onClick={() => void remove()}>Delete role</button>
        <button type="button"
                className="wb-button"
                disabled={mutation.busy}
                onClick={() => setDeleting(false)}>Cancel</button>
      </div></div> : null}
    </>}
  </section>;
}

export function RolePage({ id }: { id: string }) {
  const state = useMembers();
  if (!state.data) return <section className="wb-page"><p className={state.problem ? 'wb-problem' : 'wb-note'}
                                                          role={state.problem ? 'alert' : 'status'}>{state.problem ?? 'Loading role…'}</p></section>;
  return <RoleEditor key={id}
                     initial={state.data}
                     roleId={id}
                     change={state.change}
                     reload={state.reload} />;
}
