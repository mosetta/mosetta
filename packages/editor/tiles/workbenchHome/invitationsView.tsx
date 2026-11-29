import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Errors } from '@mosetta/core';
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

function InvitationExpiry({ expiresAtMs }: { expiresAtMs: number }): ReactElement {
  const expires = new Date(expiresAtMs);
  return <time dateTime={expires.toISOString()}>{expires.toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' })}</time>;
}

function InvitationCreatedNotice({ made, onDismiss }: { made: ICreatedInvitation; onDismiss: () => void }): ReactElement {
  return (
    <div className="wb-access__notice"
         data-test-id="invitation-created">
      <strong role="status">Invitation created. Copy the link before dismissing it.</strong>
      <a className="wb-access__url"
         href={made.url}
         rel="noreferrer"
         referrerPolicy="no-referrer">{made.url}</a>
      <p className="wb-access__note">Expires <InvitationExpiry expiresAtMs={made.expiresAtMs} /></p>
      <button type="button"
              className="wb-button"
              onClick={onDismiss}>Dismiss link</button>
    </div>
  );
}

function InvitationForm({ people, selected, disabled, onToggle, onSubmit }: {
  people: ISitePeople;
  selected: readonly string[];
  disabled: boolean;
  onToggle: (roleId: string, checked: boolean) => void;
  onSubmit: () => void;
}): ReactElement {
  return (
    <form className="wb-access__form"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}>
      <fieldset className="wb-access__group"
                disabled={disabled}>
        <legend>Roles to offer</legend>
        <div className="wb-access__choices">
          {people.roles.map((role) => (
            <label className="wb-access__option"
                   key={role.id}>
              <input type="checkbox"
                     value={role.id}
                     checked={selected.includes(role.id)}
                     onChange={(event) => onToggle(role.id, event.target.checked)} />
              {role.title}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="wb-actions">
        <button type="submit"
                className="wb-button wb-button--main"
                disabled={disabled || !selected.length}>Create invitation</button>
      </div>
    </form>
  );
}

function InvitationRows({ list, people, disabled, onRevoke }: {
  list: IInvitationList;
  people: ISitePeople;
  disabled: boolean;
  onRevoke: (invitationId: string) => void;
}): ReactElement {
  if (!list.invitations.length) return <p className="wb-access__note">No invitations yet.</p>;
  return (
    <ul className="wb-access__rows"
        aria-label="Project invitations">
      {list.invitations.map((invite) => (
        <li className="wb-access__row"
            key={invite.id}>
          <div className="wb-access__row-body">
            <span className={`wb-pill ${invitationStatus[invite.state].className}`}>{invitationStatus[invite.state].title}</span>
            <ul className="wb-access__roles"
                aria-label="Roles offered">
              {invite.roleIds.map((id) => (
                <li className="wb-chip wb-chip--role"
                    key={id}>{people.roles.find((role) => role.id === id)?.title ?? id}</li>
              ))}
            </ul>
            {invite.state === 'pending' ? <p className="wb-access__note">Expires <InvitationExpiry expiresAtMs={invite.expiresAtMs} /></p> : null}
          </div>
          {invite.state === 'pending' ? (
            <button type="button"
                    className="wb-button wb-access__danger-link"
                    disabled={disabled}
                    onClick={() => onRevoke(invite.id)}>Revoke invitation</button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function useInvitationsController({ path, people, reloadPeople }: {
  path: string | undefined;
  people: ISitePeople;
  reloadPeople(): Promise<ISitePeople | null>;
}) {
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
  const mismatch = !list || list.revision !== people.revision || list.projectId !== people.projectId;
  const locked = busy || stale || mismatch;
  const reload = async (): Promise<void> => {
    if (!path) return;
    setBusy(true);
    try {
      const next = await repository.list(path);
      const current = await reloadPeople();
      setList(next);
      setSelected([]);
      setStale(!current || current.revision !== next.revision);
      setProblem(null);
    } catch (error) {
      setProblem(Errors.toError(error).message || 'Invitations could not be reloaded.');
    } finally {
      setBusy(false);
    }
  };
  const change = async (send: () => Promise<void>): Promise<void> => {
    if (locked) return;
    setBusy(true);
    setProblem(null);
    try {
      await send();
      setSelected([]);
      setStale(true);
    } catch (error) {
      setProblem(Errors.toError(error).message || 'The invitation request did not finish.');
      setStale(true);
    } finally {
      setBusy(false);
    }
  };
  return { repository, list, selected, setSelected, made, setMade, problem, busy, stale, mismatch, locked, reload, change };
}

function InvitationNotice({ problem, needsReload, busy, onReload }: {
  problem: string | null;
  needsReload: boolean;
  busy: boolean;
  onReload: () => void;
}): ReactElement | null {
  if (!needsReload && !problem) return null;
  return (
    <div className="wb-access__notice">
      {problem ? <p className="wb-problem"
                    role="alert">{problem}</p> : null}
      {needsReload ? <p className="wb-access__note">Reload people and invitations before changing access.</p> : null}
      <button type="button"
              className="wb-button"
              disabled={busy}
              onClick={onReload}>Reload invitations and roles</button>
    </div>
  );
}

/** Stable role IDs and the displayed revision stay pinned until the user explicitly reloads. */
export function InvitationsView({ people, reloadPeople }: { people: ISitePeople; reloadPeople(): Promise<ISitePeople | null> }): ReactElement | null {
  const { info } = useHostDescription();
  const path = info?.capabilities.invitations;
  const state = useInvitationsController({ path, people, reloadPeople });
  if (!path || !people.assign) return null;
  const needsReload = state.stale || state.mismatch;
  const canQuickReload = Boolean(state.list) && !needsReload && !state.problem;
  return (
    <section className="wb-panel wb-section"
             aria-busy={state.busy}
             data-test-id="project-invitations">
      <div className="wb-access__panel-bar">
        <div className="wb-access__panel-head">
          <h2 className="wb-panel__title">Invitations</h2>
          <p className="wb-panel__lead">Create a one-time link that grants the selected roles to the person who accepts it.</p>
        </div>
        {canQuickReload ? (
          <button type="button"
                  className="wb-button"
                  aria-label="Reload invitations and roles"
                  disabled={state.busy}
                  onClick={() => void state.reload()}>Reload</button>
        ) : null}
      </div>
      {state.made ? <InvitationCreatedNotice made={state.made}
                                             onDismiss={() => state.setMade(null)} /> : null}
      {state.list || state.problem ? (
        <>
          <InvitationNotice problem={state.problem}
                            needsReload={needsReload}
                            busy={state.busy}
                            onReload={() => void state.reload()} />
          {state.list ? (
            <InvitationForm people={people}
                            selected={state.selected}
                            disabled={state.locked}
                            onToggle={(roleId, checked) => state.setSelected(checked ? [...state.selected, roleId] : state.selected.filter((id) => id !== roleId))}
                            onSubmit={() => void state.change(async () => state.setMade(await state.repository.create(path, people.revision, state.selected)))} />
          ) : null}
          {state.list ? (
            <InvitationRows list={state.list}
                            people={people}
                            disabled={state.locked}
                            onRevoke={(inviteId) => void state.change(() => state.repository.revoke(path, people.revision, inviteId))} />
          ) : null}
        </>
      ) : (
        <p className="wb-access__note"
           role="status">Loading invitations…</p>
      )}
    </section>
  );
}
