import { useEffect, useRef, useState } from 'react';
import { useHostDescription } from '../workbench/projectInfo';
import { InvitationsRepository } from './invitationsRepository';
import type { ICreatedInvitation, IInvitationList, IInvitationShown } from './invitationsRepository';
import type { ISitePeople } from './peopleModel';

const invitationStatus: Record<IInvitationShown['state'], { title: string; className: string }> = {
  pending: { title: 'Pending', className: 'wb-pill--warn' },
  accepted: { title: 'Accepted', className: 'wb-pill--on' },
  revoked: { title: 'Revoked', className: 'wb-pill--off' },
  expired: { title: 'Expired', className: '' },
};

function InvitationExpiry({ expiresAtMs }: { expiresAtMs: number }) {
  const expires = new Date(expiresAtMs);
  return <time dateTime={expires.toISOString()}>{expires.toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' })}</time>;
}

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
  return <section className="wb-panel wb-section"
                  aria-busy={busy}
                  data-test-id="project-invitations">
    <div className="wb-access__panel-bar">
      <div className="wb-access__panel-head">
        <h2 className="wb-panel__title">Invitations</h2>
        <p className="wb-panel__lead">Create a one-time link that grants the selected roles to the person who accepts it.</p>
      </div>
      {list && !stale && !mismatch && !problem ? <button type="button"
                                                         className="wb-button"
                                                         aria-label="Reload invitations and roles"
                                                         disabled={busy}
                                                         onClick={() => void reload()}>Reload</button> : null}
    </div>
    {made ? <div className="wb-access__notice"
                 data-test-id="invitation-created">
      <strong role="status">Invitation created. Copy the link before dismissing it.</strong>
      <a className="wb-access__url"
         href={made.url}
         rel="noreferrer"
         referrerPolicy="no-referrer">{made.url}</a>
      <p className="wb-access__note">Expires <InvitationExpiry expiresAtMs={made.expiresAtMs} /></p>
      <button type="button"
              className="wb-button"
              onClick={() => setMade(null)}>Dismiss link</button>
    </div> : null}
    {list || problem ? <>
      {stale || mismatch || problem ? <div className="wb-access__notice">
        {problem ? <p className="wb-problem"
                      role="alert">{problem}</p> : null}
        {stale || mismatch ? <p className="wb-access__note">Reload people and invitations before changing access.</p> : null}
        <button type="button"
                className="wb-button"
                disabled={busy}
                onClick={() => void reload()}>Reload invitations and roles</button>
      </div> : null}
      {list ? <form className="wb-access__form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void change(async () => setMade(await repository.create(path, people.revision, selected)));
                    }}>
        <fieldset className="wb-access__group"
                  disabled={busy || stale || mismatch}>
          <legend>Roles to offer</legend>
          <div className="wb-access__choices">{people.roles.map((role) => <label className="wb-access__option"
                                                                                 key={role.id}>
            <input type="checkbox"
                   value={role.id}
                   checked={selected.includes(role.id)}
                   onChange={(event) => setSelected(event.target.checked ? [...selected, role.id] : selected.filter((id) => id !== role.id))} />
            {role.title}
          </label>)}</div>
        </fieldset>
        <div className="wb-actions"><button type="submit"
                                            className="wb-button wb-button--main"
                                            disabled={busy || stale || mismatch || !selected.length}>Create invitation</button></div>
      </form> : null}
      {list?.invitations.length ? <ul className="wb-access__rows"
                                      aria-label="Project invitations">{list.invitations.map((invite) => <li className="wb-access__row"
                                                                                                             key={invite.id}>
          <div className="wb-access__row-body">
            <span className={`wb-pill ${invitationStatus[invite.state].className}`}>{invitationStatus[invite.state].title}</span>
            <ul className="wb-access__roles"
                aria-label="Roles offered">{invite.roleIds.map((id) => <li className="wb-chip wb-chip--role"
                                                                           key={id}>{people.roles.find((role) => role.id === id)?.title ?? id}</li>)}</ul>
            {invite.state === 'pending' ? <p className="wb-access__note">Expires <InvitationExpiry expiresAtMs={invite.expiresAtMs} /></p> : null}
          </div>
          {invite.state === 'pending' ? <button type="button"
                                                className="wb-button wb-access__danger-link"
                                                disabled={busy || stale || mismatch}
                                                onClick={() => void change(() => repository.revoke(path, people.revision, invite.id))}>Revoke invitation</button> : null}
        </li>)}</ul> : list ? <p className="wb-access__note">No invitations yet.</p> : null}
    </> : <p className="wb-access__note"
             role="status">Loading invitations…</p>}
  </section>;
}
