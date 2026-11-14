// The site's PEOPLE on Home: who works on the site and in which role — for the whole of it or for a
// part — and the roles the site defines for itself. Kept by the host (its capability `members`);
// the site's people see the list, whoever manages people changes it: gives a role to somebody by
// their login (theirs from their first sign-in), takes one back, defines a role of the site's own —
// a set of permissions that may include other roles. The host refuses what goes beyond what the
// person holds themselves, in its own words, shown here as they came.
import { useCallback, useEffect, useState } from 'react';
import { grantOf, heldRoleLabel, roleSummary, sitePeopleOf } from './peopleModel';
import type { ISitePeople, ISiteRole, TPeopleChange } from './peopleModel';

const ROLE_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** the form that defines a role of the site's own */
function NewRole({ list, busy, define }: { list: ISitePeople; busy: boolean; define: (change: TPeopleChange) => void }) {
  const [name, setName] = useState('');
  const [permissions, setPermissions] = useState<readonly string[]>([]);
  const [includes, setIncludes] = useState<readonly string[]>([]);
  const toggled = (held: readonly string[], one: string): string[] => (held.includes(one) ? held.filter((kept) => kept !== one) : [...held, one]);
  const named = ROLE_NAME_RE.test(name) && !list.roles.some((role) => role.builtIn && role.name === name);
  return (
    <form className="workbench__home-people-form workbench__home-people-form--role"
          data-test-id="workbench-home-role-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!named) return;
            define({ do: 'role', role: { name, permissions, includes } });
            setName('');
            setPermissions([]);
            setIncludes([]);
          }}>
      <input className="workbench__home-people-input"
             data-test-id="workbench-home-role-name"
             placeholder="a new role: blog-editor"
             value={name}
             onChange={(e) => setName(e.target.value.toLowerCase())} />
      <fieldset className="workbench__home-people-set">
        <legend className="workbench__home-fact-label">it includes</legend>
        {list.roles.filter((role) => role.name !== name).map((role) => (
          <label key={role.name}
                 className="workbench__home-people-check"
                 data-tooltip={roleSummary(role)}>
            <input type="checkbox"
                   checked={includes.includes(role.name)}
                   onChange={() => setIncludes(toggled(includes, role.name))} />
            {role.name}
          </label>
        ))}
      </fieldset>
      <fieldset className="workbench__home-people-set">
        <legend className="workbench__home-fact-label">and may</legend>
        {list.permissions.map((permission) => (
          <label key={permission.name}
                 className="workbench__home-people-check"
                 data-tooltip={permission.about}>
            <input type="checkbox"
                   checked={permissions.includes(permission.name)}
                   onChange={() => setPermissions(toggled(permissions, permission.name))} />
            {permission.title}
          </label>
        ))}
      </fieldset>
      <button type="submit"
              className="workbench__home-resource-action"
              data-test-id="workbench-home-role-define"
              disabled={busy || !named}>
        Define the role
      </button>
    </form>
  );
}

/** one role of the site, in a line: what it holds; one of the site's own may be removed */
function RoleRow({ role, manage, busy, change }: { role: ISiteRole; manage: boolean; busy: boolean; change: (change: TPeopleChange) => void }) {
  return (
    <li className="workbench__home-people-role"
        data-test-id="workbench-home-role"
        data-role={role.name}>
      <span className="workbench__home-people-chip">{role.name}</span>
      <span className="workbench__home-people-holds">{roleSummary(role)}</span>
      {manage && !role.builtIn ? (
        <button type="button"
                className="workbench__home-resource-action workbench__home-resource-action--quiet"
                data-test-id="workbench-home-role-remove"
                data-tooltip="Remove the role — it is taken back from whoever holds it"
                disabled={busy}
                onClick={() => change({ do: 'unrole', name: role.name })}>
          Remove
        </button>
      ) : null}
    </li>
  );
}

/**
 * `path` — where the host keeps the site's people (its capability `members`); `via` — the sign-in
 * the person asking came by: somebody new is named by their login there.
 */
export function PeopleCard({ path, via }: { path: string; via: string }) {
  const [list, setList] = useState<ISitePeople | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [login, setLogin] = useState('');
  const [role, setRole] = useState('editor');
  const [where, setWhere] = useState('');
  const [rolesOpen, setRolesOpen] = useState(false);

  /** the door asked — the list back, or the host's own words why not */
  const ask = useCallback(async (change?: TPeopleChange): Promise<boolean> => {
    setBusy(true);
    setFailure(null);
    try {
      const res = await fetch(path, change
        ? { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(change) }
        : { headers: { accept: 'application/json' } });
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      const answered = res.ok ? sitePeopleOf(body) : null;
      if (!answered) {
        // nothing to show where the list was never read: the card stays away
        if (change) setFailure(body?.error?.message ?? `the site answered ${res.status}`);
        return false;
      }
      setList(answered);
      return true;
    } catch (e) {
      if (change) setFailure((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }, [path]);

  useEffect(() => {
    void ask();
  }, [ask]);

  if (!list) return null;
  const change = (asked: TPeopleChange) => void ask(asked);
  const grant = grantOf(login, via, role, where);
  return (
    <div className="workbench__home-fact workbench__home-people"
         data-test-id="workbench-home-people"
         aria-busy={busy ? true : undefined}>
      <span className="workbench__home-fact-label">people — who works on this site, and in which role</span>
      <ul className="workbench__home-people-list">
        {list.people.map((person) => (
          <li key={person.id}
              className="workbench__home-people-person"
              data-test-id="workbench-home-person"
              data-login={person.login}>
            <span className="workbench__home-people-login">{person.login}</span>
            <span className="workbench__home-people-roles">
              {person.grants.map((held) => (
                <span key={heldRoleLabel(held)}
                      className="workbench__home-people-chip"
                      data-test-id="workbench-home-person-role">
                  {heldRoleLabel(held)}
                  {list.manage ? (
                    <button type="button"
                            className="workbench__home-people-take"
                            data-test-id="workbench-home-person-role-take"
                            aria-label={`Take ${heldRoleLabel(held)} back from ${person.login}`}
                            data-tooltip="Take this role back"
                            disabled={busy}
                            onClick={() => change({ do: 'revoke', person: { id: person.id }, role: held.role, ...(held.where ? { where: held.where } : {}) })}>
                      ×
                    </button>
                  ) : null}
                </span>
              ))}
            </span>
          </li>
        ))}
      </ul>
      {list.manage ? (
        <form className="workbench__home-people-form"
              data-test-id="workbench-home-people-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!grant) return;
                void ask(grant).then((given) => {
                  if (!given) return;
                  setLogin('');
                  setWhere('');
                });
              }}>
          <input className="workbench__home-people-input"
                 data-test-id="workbench-home-people-login"
                 placeholder={`their ${via} login`}
                 value={login}
                 onChange={(e) => setLogin(e.target.value)} />
          <select className="workbench__home-people-input"
                  data-test-id="workbench-home-people-role"
                  value={role}
                  onChange={(e) => setRole(e.target.value)}>
            {list.roles.map((known) => <option key={known.name}
                                               value={known.name}>{known.name}</option>)}
          </select>
          <input className="workbench__home-people-input"
                 data-test-id="workbench-home-people-where"
                 data-tooltip="A part of the site the role is for — a page (pages/home) or everything under a path (pages/blog/*). Empty: the whole site"
                 placeholder="the whole site"
                 value={where}
                 onChange={(e) => setWhere(e.target.value)} />
          <button type="submit"
                  className="workbench__home-resource-action"
                  data-test-id="workbench-home-people-give"
                  disabled={busy || !grant}>
            Give the role
          </button>
        </form>
      ) : null}
      {failure ? <span className="workbench__home-resource-failure"
                       data-test-id="workbench-home-people-failure">{failure}</span> : null}
      <button type="button"
              className="workbench__home-notes-edit"
              data-test-id="workbench-home-roles-toggle"
              aria-expanded={rolesOpen}
              onClick={() => setRolesOpen(!rolesOpen)}>
        {rolesOpen ? 'Hide the roles' : `The site's roles (${list.roles.length})`}
      </button>
      {rolesOpen ? (
        <>
          <ul className="workbench__home-people-list">
            {list.roles.map((known) => <RoleRow key={known.name}
                                                role={known}
                                                manage={list.manage}
                                                busy={busy}
                                                change={change} />)}
          </ul>
          {list.manage ? <NewRole list={list}
                                  busy={busy}
                                  define={change} /> : null}
        </>
      ) : null}
    </div>
  );
}
