/**
 * @ui-surface workbench.roles — Custom roles creation, editing, ROLE_IN_USE guard, and deletion
 * @ui-case workbench.roles.lifecycle-and-in-use-guard [browser] — Owner creates and edits custom role, hits ROLE_IN_USE guard while invited, and deletes role after revoking
 */
import { useState } from 'react';
import type { ReactElement } from 'react';
import { Link, useRouter } from '@mosetta/react';
import { RolePolicy } from '@mosetta/server-action/access';
import type { IPermissionScope } from '@mosetta/server-action/access';
import { NEW_ITEM } from '../workbench/workbenchAddress';
import { SitePeopleModel } from './peopleModel';
import type { ISitePeople, ISiteRole } from './peopleModel';
import { useMembers, useMembersAddress } from './membersState';
import type { IMembersState } from './membersState';
import { MemberChangeProblem, useMemberChange } from './memberChanges';
import { RoleCapabilitiesPanel, RoleDeleteDanger, RoleDetailsPanel, RoleEffectivePanel } from './roleEditorParts';
import '../content/workbenchPage.css';
import './workbenchAccess.css';

export function RolesView(): ReactElement {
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
      <p className="wb-card__lead">{SitePeopleModel.roleSummary({ role, scopes: data.scopes, roles: data.roles, permissions: data.permissions })}</p>
      <div className="wb-card__foot"><Link className="wb-button"
                                           href={href('roles', role.id)}>{data.manage && !role.protected ? 'Settings' : 'Details'}</Link></div>
    </li>)}</ul> : data ? <div className="wb-empty"><p>No roles to show.</p></div> : null}
  </section>;
}

function roleIntroOf(creating: boolean, permitted: boolean, isProtected: boolean): string {
  if (isProtected) return 'The system Owner role has full access to the project and its scopes.';
  if (creating) return 'Add capabilities for this role, include other roles, or use both.';
  return permitted ? 'Changes apply to everyone who holds this role.' : 'You can view this role’s definition.';
}

function evaluateRolePolicy(list: ISitePeople, current: ISiteRole): { invalid: boolean; effective: readonly IPermissionScope[] } {
  const roles = [...list.roles.filter((role) => role.id !== current.id), current];
  const policy = new RolePolicy(list.projectId, roles, list.scopes.map((one) => one.id), list.permissions);
  return { invalid: policy.issues().length > 0, effective: policy.expand([{ roleId: current.id }]) };
}

function deriveRoleState(options: {
  list: ISitePeople;
  id: string;
  original: ISiteRole | undefined;
  title: string;
  allowances: readonly IPermissionScope[];
  includes: readonly string[];
  permission: string;
  scope: string;
  busy: boolean;
  stale: boolean;
}) {
  const { list, id, original, title, allowances, includes, permission, scope, busy, stale } = options;
  const permitted = list.manage && !original?.protected;
  const definition = list.permissions.find((one) => one.name === permission);
  const scopeId = definition?.target === 'project' ? '*' : scope;
  const current: ISiteRole = { projectId: list.projectId, id, title: title.trim(), allowances, includes, protected: original?.protected ?? false };
  const { invalid, effective } = evaluateRolePolicy(list, current);
  const disabled = !permitted || busy || stale;
  const includeOptions = list.roles.filter((role) => role.id !== id);
  const alreadyAdded = allowances.some((one) => one.permission === permission && one.scopeId === scopeId);
  return { permitted, definition, scopeId, current, invalid, effective, disabled, includeOptions, alreadyAdded };
}

function useRoleEditorController({ initial, roleId, change, reload }: {
  initial: ISitePeople; roleId: string; change: IMembersState['change']; reload: IMembersState['reload'];
}) {
  // Background discovery never changes the revision or definition this form is editing.
  const [list, setList] = useState(initial);
  const creating = roleId === NEW_ITEM;
  const original = list.roles.find((role) => role.id === roleId);
  const [id] = useState(() => (creating ? `r_${crypto.randomUUID()}` : roleId));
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
  const derived = deriveRoleState({ list, id, original, title, allowances, includes, permission, scope, busy: mutation.busy, stale: mutation.stale });
  const refresh = async (): Promise<void> => {
    const next = await reload();
    if (!next) return;
    setList(next);
    const role = next.roles.find((one) => one.id === roleId);
    setTitle(role?.title ?? '');
    setAllowances(role?.allowances ?? []);
    setIncludes(role?.includes ?? []);
    setDeleting(false);
  };
  const navigate = async (to: string): Promise<void> => {
    if (!await router.navigate(to)) window.location.assign(to);
  };
  const save = async (): Promise<void> => {
    if (derived.disabled || derived.invalid || removed || (!creating && !original)) return;
    const next = await mutation.send(list.revision, { do: 'define', role: { projectId: derived.current.projectId, id, title: derived.current.title, allowances, includes } });
    if (next) {
      setList(next);
      await navigate(href('roles', id));
    }
  };
  const remove = async (): Promise<void> => {
    if (derived.disabled || !original || !deleting) return;
    const next = await mutation.send(list.revision, { do: 'delete', roleId });
    if (next) {
      setList(next);
      setRemoved(true);
      await navigate(href('roles'));
    }
  };
  const toggleInclude = (targetId: string): void => {
    setIncludes(includes.includes(targetId) ? includes.filter((one) => one !== targetId) : [...includes, targetId]);
  };
  const addAllowance = (): void => {
    if (!derived.alreadyAdded) setAllowances([...allowances, { permission, scopeId: derived.scopeId }]);
  };
  const removeAllowance = (index: number): void => {
    setAllowances(allowances.filter((_one, at) => at !== index));
  };
  return {
    list, creating, original, title, setTitle, allowances, includes,
    permission, setPermission, setScope, deleting, setDeleting, removed, mutation, href,
    ...derived, refresh, save, remove, toggleInclude, addAllowance, removeAllowance,
  };
}

function RoleEditorBody({ s }: { s: ReturnType<typeof useRoleEditorController> }): ReactElement {
  return (
    <>
      <form className="wb-access__form"
            onSubmit={(event) => {
              event.preventDefault();
              void s.save();
            }}>
        <RoleDetailsPanel title={s.title}
                          includes={s.includes}
                          includeOptions={s.includeOptions}
                          list={s.list}
                          permitted={s.permitted}
                          disabled={s.disabled}
                          href={s.href}
                          onTitle={s.setTitle}
                          onToggleInclude={s.toggleInclude} />
        <RoleCapabilitiesPanel list={s.list}
                               allowances={s.allowances}
                               permission={s.permission}
                               scopeId={s.scopeId}
                               definition={s.definition}
                               permitted={s.permitted}
                               disabled={s.disabled}
                               alreadyAdded={s.alreadyAdded}
                               onPermission={s.setPermission}
                               onScope={s.setScope}
                               onAdd={s.addAllowance}
                               onRemove={s.removeAllowance} />
        <RoleEffectivePanel list={s.list}
                            effective={s.effective}
                            invalid={s.invalid}
                            creating={s.creating}
                            hasTitle={Boolean(s.current.title)} />
        {s.permitted ? (
          <div className="wb-actions">
            <button type="submit"
                    className="wb-button wb-button--main"
                    disabled={s.disabled || s.invalid}>{s.mutation.busy ? 'Working…' : 'Save role'}</button>
          </div>
        ) : null}
      </form>
      {!s.creating && s.permitted ? (
        <RoleDeleteDanger title={s.original?.title}
                          deleting={s.deleting}
                          disabled={s.disabled}
                          busy={s.mutation.busy}
                          onAsk={() => s.setDeleting(true)}
                          onCancel={() => s.setDeleting(false)}
                          onDelete={() => void s.remove()} />
      ) : null}
    </>
  );
}

function RoleEditor(props: {
  initial: ISitePeople; roleId: string; change: IMembersState['change']; reload: IMembersState['reload'];
}): ReactElement {
  const s = useRoleEditorController(props);
  const emptyMessage = s.removed ? 'This role was deleted.' : (!s.creating && !s.original) ? 'This role is unavailable.' : null;
  const heading = s.creating ? 'Create role' : s.original?.title ?? 'Role';
  return (
    <section className="wb-page wb-page--narrow wb-access"
             data-test-id="workbench-role-page"
             aria-busy={s.mutation.busy}
             data-frozen={s.mutation.busy || undefined}>
      <Link className="wb-back"
            href={s.href('roles')}>Roles</Link>
      <header className="wb-page__header">
        <div>
          <h1 className="wb-page__heading">{heading}</h1>
          <p className="wb-page__intro">{roleIntroOf(s.creating, s.permitted, Boolean(s.original?.protected))}</p>
        </div>
        {s.original?.protected ? <span className="wb-pill">System role</span> : null}
      </header>
      <MemberChangeProblem mutation={s.mutation}
                           list={s.list}
                           reload={s.refresh} />
      {emptyMessage ? <div className="wb-empty"><p>{emptyMessage}</p></div> : <RoleEditorBody s={s} />}
    </section>
  );
}

export function RolePage({ id }: { id: string }): ReactElement {
  const state = useMembers();
  if (!state.data) return <section className="wb-page wb-access"><p className={state.problem ? 'wb-problem' : 'wb-note'}
                                                                    role={state.problem ? 'alert' : 'status'}>{state.problem ?? 'Loading role…'}</p></section>;
  return <RoleEditor key={id}
                     initial={state.data}
                     roleId={id}
                     change={state.change}
                     reload={state.reload} />;
}
