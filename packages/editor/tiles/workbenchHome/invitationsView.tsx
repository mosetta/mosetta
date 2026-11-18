import { useEffect, useRef, useState } from 'react';
import { useHostDescription } from '../workbench/projectInfo';
import { InvitationsRepository } from './invitationsRepository';
import type { ICreatedInvitation, IInvitationList } from './invitationsRepository';
import type { ISitePeople } from './peopleModel';

/** Stable role IDs and the displayed revision stay pinned until the user explicitly reloads. */
export function InvitationsView({ people, reloadPeople }: { people: ISitePeople; reloadPeople(): Promise<ISitePeople | null> }) {
  const { info } = useHostDescription();
  const path = info?.capabilities.invitations;
  const repository = useRef(new InvitationsRepository()).current;
  const [list, setList] = useState<IInvitationList | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [made, setMade] = useState<ICreatedInvitation | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  useEffect(() => {
    let active = true;
    if (path && people.assign) void repository.list(path).then((next) => {
      if (active) setList(next);
    }, () => {
      if (active) setProblem('Invitations could not be loaded.');
    });
    return () => {
      active = false;
    };
  }, [path, repository, people.assign]);
  if (!path || !people.assign) return null;
  const mismatch = !list || list.revision !== people.revision || list.projectId !== people.projectId;
  const reload = async () => {
    setBusy(true);
    try {
      const next = await repository.list(path);
      const current = await reloadPeople();
      setList(next); setSelected([]); setStale(!current || current.revision !== next.revision); setProblem(null);
    } catch {
      setProblem('Invitations could not be reloaded.');
    } finally {
      setBusy(false);
    }
  };
  const change = async (send: () => Promise<void>) => {
    if (busy || stale || mismatch) return;
    setBusy(true); setProblem(null);
    try {
      await send(); setSelected([]); setStale(true);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'The invitation request did not finish.'); setStale(true);
    } finally {
      setBusy(false);
    }
  };
  return <section className="wb-panel"
                  aria-busy={busy}
                  data-test-id="project-invitations">
    <h2>Invitations</h2><p>A link offers whole roles to the first signed-in person who explicitly accepts it. Links expire after seven days unless this installation uses another lifetime.</p>
    {problem ? <p role="alert">{problem}</p> : null}
    {made ? <div data-test-id="invitation-created"><p>Copy this link now. It is shown only once.</p>
      <a href={made.url}
         rel="noreferrer"
         referrerPolicy="no-referrer">{made.url}</a><p>Expires {new Date(made.expiresAtMs).toISOString()}</p>
      <button type="button"
              onClick={() => setMade(null)}>Dismiss link</button></div> : null}
    {stale || mismatch ? <p>Reload people and invitations before changing access.</p> : null}
    <button type="button"
            disabled={busy}
            onClick={() => void reload()}>Reload invitations and roles</button>
    <form onSubmit={(event) => {
      event.preventDefault();
      void change(async () => setMade(await repository.create(path, people.revision, selected)));
    }}><fieldset disabled={busy || stale || mismatch}><legend>Roles to offer</legend>
        {people.roles.map((role) => <label key={role.id}><input type="checkbox"
                                                                value={role.id}
                                                                checked={selected.includes(role.id)}
                                                                onChange={(event) => setSelected(event.target.checked ? [...selected, role.id] : selected.filter((id) => id !== role.id))} />{role.title}</label>)}
        <button type="submit"
                disabled={!selected.length}>Create invitation</button>
      </fieldset></form>
    <ul>{list?.invitations.map((invite) => <li key={invite.id}><span>{invite.roleIds.map((id) => people.roles.find((role) => role.id === id)?.title ?? id).join(', ')} — {invite.state}</span>
      {invite.state === 'pending' ? <button type="button"
                                            disabled={busy || stale || mismatch}
                                            onClick={() => void change(() => repository.revoke(path, people.revision, invite.id))}>Revoke invitation</button> : null}</li>)}</ul>
  </section>;
}
