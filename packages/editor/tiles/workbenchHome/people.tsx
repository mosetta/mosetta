// Whole-role assignments and explicit operation/scope pairs. The host authorizes every write.
import { useCallback, useEffect, useState } from 'react';
import type { IPermissionScope } from '@mosetta/server-action/access';
import { heldRoleLabel, roleSummary, sitePeopleOf } from './peopleModel';
import type { ISitePeople, ISiteRole, TPeopleChange } from './peopleModel';

function RoleForm({ list, initial, busy, save, cancel }: {
  list: ISitePeople; initial: ISiteRole | null; busy: boolean;
  save: (change: TPeopleChange) => void; cancel: () => void;
}) {
  const [id] = useState(() => initial?.id ?? `r_${crypto.randomUUID()}`);
  const [title, setTitle] = useState(initial?.title ?? '');
  const [allowances, setAllowances] = useState<readonly IPermissionScope[]>(initial?.allowances ?? []);
  const [includes, setIncludes] = useState<readonly string[]>(initial?.includes ?? []);
  const [permission, setPermission] = useState(list.permissions[0]?.name ?? '');
  const [scope, setScope] = useState('common');
  const definition = list.permissions.find((one) => one.name === permission);
  const scopeId = definition?.target === 'project' ? '*' : scope;
  return (
    <form className="workbench__home-people-form workbench__home-people-form--role"
          data-test-id="workbench-home-role-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!title.trim()) return;
            save({ do: 'define', role: { projectId: list.projectId, id, title: title.trim(), allowances, includes } });
          }}>
      <input className="workbench__home-people-input"
             aria-label="Role title"
             placeholder="Blog Editor"
             data-test-id="workbench-home-role-name"
             value={title}
             onChange={(event) => setTitle(event.target.value)}
             maxLength={80} />
      <fieldset className="workbench__home-people-set">
        <legend className="workbench__home-fact-label">Includes whole roles</legend>
        {list.roles.filter((role) => role.id !== initial?.id).map((role) => (
          <label key={role.id}
                 className="workbench__home-people-check"
                 data-tooltip={roleSummary(role, list.scopes, list.roles)}>
            <input type="checkbox"
                   checked={includes.includes(role.id)}
                   onChange={() => setIncludes(includes.includes(role.id) ? includes.filter((id) => id !== role.id) : [...includes, role.id])} />
            {role.title}
          </label>
        ))}
      </fieldset>
      <fieldset className="workbench__home-people-set">
        <legend className="workbench__home-fact-label">Capabilities</legend>
        <select aria-label="Operation"
                value={permission}
                onChange={(event) => setPermission(event.target.value)}>
          {list.permissions.map((one) => <option key={one.name}
                                                 value={one.name}>{one.title}</option>)}
        </select>
        <select aria-label="Scope"
                value={scopeId}
                disabled={definition?.target === 'project'}
                onChange={(event) => setScope(event.target.value)}>
          {list.scopes.map((one) => <option key={one.id}
                                            value={one.id}>{one.title}</option>)}
          <option value="*">All current and future scopes</option>
        </select>
        <button type="button"
                className="workbench__home-resource-action"
                disabled={!definition || busy}
                onClick={() => {
                  if (!allowances.some((one) => one.permission === permission && one.scopeId === scopeId)) setAllowances([...allowances, { permission, scopeId }]);
                }}>Add capability</button>
        {allowances.map((one, index) => (
          <label key={`${one.permission}:${one.scopeId}`}
                 className="workbench__home-people-check">
            {one.permission} · {one.scopeId === '*' ? 'all scopes' : list.scopes.find((item) => item.id === one.scopeId)?.title ?? one.scopeId}
            <button type="button"
                    aria-label={`Remove ${one.permission}`}
                    disabled={busy}
                    onClick={() => setAllowances(allowances.filter((_kept, at) => at !== index))}>×</button>
          </label>
        ))}
      </fieldset>
      <button type="submit"
              className="workbench__home-resource-action"
              data-test-id="workbench-home-role-define"
              disabled={busy || !title.trim()}>Save role</button>
      <button type="button"
              className="workbench__home-resource-action"
              onClick={cancel}>Cancel</button>
    </form>
  );
}

export function PeopleCard({ path }: { path: string }) {
  const [list, setList] = useState<ISitePeople | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [userId, setUserId] = useState('');
  const [roleId, setRoleId] = useState('editor');
  const [form, setForm] = useState<{ role: ISiteRole | null } | null>(null);
  const ask = useCallback(async (change?: TPeopleChange, revision?: number): Promise<void> => {
    setBusy(true);
    setFailure(null);
    try {
      const response = await fetch(path, change ? {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ revision, change }),
      } : { headers: { accept: 'application/json' } });
      const body = await response.json() as { error?: { message?: string } };
      const answered = response.ok ? sitePeopleOf(body) : null;
      if (answered) {
        setList(answered);
        if (change) {
          setForm(null); setUserId('');
        }
      } else if (change) {
        setFailure(body?.error?.message ?? `The site answered ${response.status}`);
        if (response.status === 409) {
          const refreshed = await fetch(path, { headers: { accept: 'application/json' } });
          const current = refreshed.ok ? sitePeopleOf(await refreshed.json()) : null;
          if (current) {
            setList(current); setForm(null);
          }
        }
      }
    } catch (error) {
      if (change) setFailure((error as Error).message);
    } finally {
      setBusy(false);
    }
  }, [path]);
  useEffect(() => {
    void ask();
  }, [ask]);
  if (!list) return null;
  const change = (command: TPeopleChange) => {
    void ask(command, list.revision);
  };
  return (
    <div className="workbench__home-fact workbench__home-people"
         data-test-id="workbench-home-people"
         aria-busy={busy || undefined}>
      <span className="workbench__home-fact-label">People and roles</span>
      <ul className="workbench__home-people-list">
        {list.people.map((person) => (
          <li key={person.id}
              className="workbench__home-people-person"
              data-test-id="workbench-home-person"
              data-login={person.login}>
            <span className="workbench__home-people-login"
                  title={person.id}>{person.login}</span>
            <span className="workbench__home-people-roles">
              {person.grants.map((held) => (
                <span key={held.roleId}
                      className="workbench__home-people-chip"
                      data-test-id="workbench-home-person-role">
                  {heldRoleLabel(held, list.roles)}
                  {list.assign ? <button type="button"
                                         className="workbench__home-people-take"
                                         data-test-id="workbench-home-person-role-take"
                                         aria-label={`Revoke ${heldRoleLabel(held, list.roles)} from ${person.login}`}
                                         disabled={busy}
                                         onClick={() => change({ do: 'revoke', userId: person.id, roleId: held.roleId })}>×</button> : null}
                </span>
              ))}
            </span>
          </li>
        ))}
      </ul>
      {list.assign ? (
        <form className="workbench__home-people-form"
              onSubmit={(event) => {
                event.preventDefault(); if (userId.trim()) change({ do: 'assign', userId: userId.trim(), roleId });
              }}>
          <input className="workbench__home-people-input"
                 aria-label="Participant's Mosetta ID"
                 placeholder="Participant’s Mosetta ID"
                 value={userId}
                 onChange={(event) => setUserId(event.target.value)} />
          <select aria-label="Role"
                  value={roleId}
                  onChange={(event) => setRoleId(event.target.value)}>
            {list.roles.map((role) => <option key={role.id}
                                              value={role.id}>{role.title}</option>)}
          </select>
          <button type="submit"
                  className="workbench__home-resource-action"
                  disabled={busy || !userId.trim()}>Assign role</button>
        </form>
      ) : null}
      <ul className="workbench__home-people-list">
        {list.roles.map((role) => (
          <li key={role.id}
              className="workbench__home-people-role"
              data-test-id="workbench-home-role"
              data-role={role.id}>
            <span className="workbench__home-people-chip">{role.title}</span>
            <span className="workbench__home-people-holds">{roleSummary(role, list.scopes, list.roles)}</span>
            {list.manage && !role.protected ? <>
              <button type="button"
                      className="workbench__home-resource-action"
                      disabled={busy}
                      onClick={() => setForm({ role })}>Edit</button>
              <button type="button"
                      className="workbench__home-resource-action"
                      data-test-id="workbench-home-role-remove"
                      disabled={busy}
                      onClick={() => change({ do: 'delete', roleId: role.id })}>Delete</button>
            </> : null}
          </li>
        ))}
      </ul>
      {list.manage && !form ? <button type="button"
                                      className="workbench__home-resource-action"
                                      disabled={busy}
                                      onClick={() => setForm({ role: null })}>New role</button> : null}
      {form ? <RoleForm key={form.role?.id ?? 'new'}
                        list={list}
                        initial={form.role}
                        busy={busy}
                        save={change}
                        cancel={() => setForm(null)} /> : null}
      {failure ? <div role="alert"
                      className="pages-panel__error">{failure}</div> : null}
    </div>
  );
}
