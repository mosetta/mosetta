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
import './workbenchAccess.css';

export function RolesView() {
  const { data, problem } = useMembers();
  const href = useMembersAddress();
  return <section className="wb-page wb-access"
                  data-test-id="workbench-roles">
    <header className="wb-page__header"><div><h1 className="wb-page__heading">Roles</h1>
      <p className="wb-page__intro">Define which operations are allowed in each scope, then assign roles to people.</p></div>
    {data?.manage ? <Link className="wb-button wb-button--main"
                          href={href('roles', NEW_ITEM)}>Create role</Link> : null}</header>
    {problem ? <p className="wb-problem"
                  role="alert">{problem}</p> : null}
    {!data && !problem ? <p className="wb-note"
                            role="status">Loading roles…</p> : null}
    {data?.roles.length ? <ul className="wb-cards">{data.roles.map((role) => <li className="wb-card"
                                                                                 key={role.id}
                                                                                 data-test-id="role-card">
      <div className="wb-card__top">
        <Link className="wb-card__title"
              href={href('roles', role.id)}>{role.title}</Link>
        {role.protected ? <span className="wb-pill">System role</span> : null}
      </div>
      <p className="wb-card__lead">{roleSummary(role, data.scopes, data.roles, data.permissions)}</p>
      <div className="wb-card__foot"><Link className="wb-button"
                                           href={href('roles', role.id)}>{data.manage && !role.protected ? 'Settings' : 'Details'}</Link></div>
    </li>)}</ul> : data ? <div className="wb-empty"><p>No roles to show.</p></div> : null}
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
  const includeOptions = list.roles.filter((role) => role.id !== id);
  const alreadyAdded = allowances.some((one) => one.permission === permission && one.scopeId === scopeId);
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
  return <section className="wb-page wb-page--narrow wb-access"
                  data-test-id="workbench-role-page"
                  aria-busy={mutation.busy}
                  data-frozen={mutation.busy || undefined}>
    <Link className="wb-back"
          href={href('roles')}>Roles</Link>
    <header className="wb-page__header">
      <div><h1 className="wb-page__heading">{creating ? 'Create role' : original?.title ?? 'Role'}</h1>
        <p className="wb-page__intro">{original?.protected ? 'The system Owner role has full access to the project and its scopes.'
          : creating ? 'Add capabilities for this role, include other roles, or use both.'
            : permitted ? 'Changes apply to everyone who holds this role.' : 'You can view this role’s definition.'}</p></div>
      {original?.protected ? <span className="wb-pill">System role</span> : null}
    </header>
    <MemberChangeProblem mutation={mutation}
                         list={list}
                         reload={refresh} />
    {removed ? <div className="wb-empty"><p>This role was deleted.</p></div> : !creating && !original ? <div className="wb-empty"><p>This role is unavailable.</p></div> : <>
      <form className="wb-access__form"
            onSubmit={(event) => {
              event.preventDefault(); void save();
            }}>
        <section className="wb-panel">
          <h2 className="wb-panel__title">Role details</h2>
          <label className="wb-access__field">Title<input className="wb-input"
                                                          aria-label="Role title"
                                                          required
                                                          maxLength={80}
                                                          value={title}
                                                          disabled={disabled}
                                                          onChange={(event) => setTitle(event.target.value)} /></label>
          {permitted ? <fieldset className="wb-access__group"
                                 disabled={disabled}>
            <legend>Include whole roles</legend>
            {includeOptions.length ? <div className="wb-access__choices">{includeOptions.map((role) => <label className="wb-access__option"
                                                                                                              key={role.id}>
              <input type="checkbox"
                     checked={includes.includes(role.id)}
                     onChange={() => setIncludes(includes.includes(role.id)
                       ? includes.filter((one) => one !== role.id) : [...includes, role.id])} />{role.title}
            </label>)}</div> : <p className="wb-access__note">There are no other roles to include.</p>}
          </fieldset> : includes.length ? <ul className="wb-access__roles"
                                              aria-label="Included roles">{includes.map((roleId) => <li key={roleId}>
              <Link className="wb-chip wb-chip--role"
                    href={href('roles', roleId)}>{list.roles.find((role) => role.id === roleId)?.title ?? roleId}</Link>
            </li>)}</ul> : null}
        </section>
        {permitted || allowances.length ? <section className="wb-panel">
          <h2 className="wb-panel__title">Capabilities</h2>
          {permitted ? <>
            <div className="wb-access__fields">
              <label className="wb-access__field">Operation<select className="wb-input"
                                                                   aria-label="Operation"
                                                                   value={permission}
                                                                   disabled={disabled}
                                                                   onChange={(event) => setPermission(event.target.value)}>
                {list.permissions.map((one) => <option key={one.name}
                                                       value={one.name}>{one.title}</option>)}
              </select></label>
              <label className="wb-access__field">Scope<select className="wb-input"
                                                               aria-label="Capability scope"
                                                               value={scopeId}
                                                               disabled={disabled || definition?.target === 'project'}
                                                               onChange={(event) => setScope(event.target.value)}>
                {list.scopes.map((one) => <option key={one.id}
                                                  value={one.id}>{one.title}</option>)}
                <option value="*">{definition?.target === 'project' ? 'Entire project' : 'All current and future scopes'}</option>
              </select></label>
              {definition?.about ? <p className="wb-access__note">{definition.about}</p> : null}
            </div>
            <button type="button"
                    className="wb-button"
                    disabled={disabled || !definition || alreadyAdded}
                    onClick={() => {
                      if (!alreadyAdded) setAllowances([...allowances, { permission, scopeId }]);
                    }}>Add capability</button>
          </> : null}
          {allowances.length ? <ul className="wb-access__rows">{allowances.map((one, index) => <li className="wb-access__row"
                                                                                                   key={`${one.permission}:${one.scopeId}`}>
            <span>{label(one)}</span>
            {permitted ? <button type="button"
                                 className="wb-button wb-access__danger-link"
                                 aria-label={`Remove ${label(one)}`}
                                 disabled={disabled}
                                 onClick={() => setAllowances(allowances.filter((_one, at) => at !== index))}>Remove</button> : null}
          </li>)}</ul> : null}
        </section> : null}
        <section className="wb-panel"
                 aria-live="polite">
          <h2 className="wb-panel__title">Resulting capabilities</h2>
          {invalid ? <p className="wb-access__note">{creating && !current.title
            ? 'Name the role to preview its capabilities.' : 'Use a title, known operations and scopes, and roles without circular inclusions.'}</p>
            : effective.length ? <ul className="wb-access__summary">{effective.map((one) => <li key={`${one.permission}:${one.scopeId}`}>{label(one)}</li>)}</ul>
              : <p className="wb-access__note">This role grants no capabilities.</p>}
        </section>
        {permitted ? <div className="wb-actions"><button type="submit"
                                                         className="wb-button wb-button--main"
                                                         disabled={disabled || invalid}>{mutation.busy ? 'Working…' : 'Save role'}</button></div> : null}
      </form>
      {!creating && permitted ? <div className="wb-access__danger">{deleting ? <div className="wb-panel wb-access__danger-panel">
        <h2 className="wb-panel__title">Delete {original?.title}?</h2>
        <p className="wb-access__note">Remove its assignments, inclusions and active invitations first.</p>
        <div className="wb-actions">
          <button type="button"
                  className="wb-button wb-button--danger"
                  disabled={disabled}
                  onClick={() => void remove()}>Delete role</button>
          <button type="button"
                  className="wb-button"
                  disabled={mutation.busy}
                  onClick={() => setDeleting(false)}>Cancel</button>
        </div>
      </div> : <button type="button"
                       className="wb-button wb-access__danger-link"
                       disabled={disabled}
                       onClick={() => setDeleting(true)}>Delete role</button>}</div> : null}
    </>}
  </section>;
}

export function RolePage({ id }: { id: string }) {
  const state = useMembers();
  if (!state.data) return <section className="wb-page wb-access"><p className={state.problem ? 'wb-problem' : 'wb-note'}
                                                                    role={state.problem ? 'alert' : 'status'}>{state.problem ?? 'Loading role…'}</p></section>;
  return <RoleEditor key={id}
                     initial={state.data}
                     roleId={id}
                     change={state.change}
                     reload={state.reload} />;
}
