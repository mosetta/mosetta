import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Errors } from '@mosetta/core';
import { ConfirmDialog, Select } from '@mosetta/ui';
import '@mosetta/ui/select.css';
import '@mosetta/ui/dialog.css';
import { CopyIcon, TrashIcon } from '../content/workbenchIcons';
import { WorkbenchSkeleton } from '../content/workbenchSkeleton';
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
  const [copied, setCopied] = useState(false);
  const copyLink = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(made.url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // fallback: clipboard API unavailable
    }
  };
  return (
    <div className="wb-access__notice"
         data-test-id="invitation-created">
      <strong role="status">Invitation created. Copy the one-time link before dismissing it.</strong>
      <a className="wb-access__url"
         href={made.url}
         rel="noreferrer"
         referrerPolicy="no-referrer">{made.url}</a>
      <p className="wb-access__note">Expires <InvitationExpiry expiresAtMs={made.expiresAtMs} /></p>
      <div className="wb-actions">
        <button type="button"
                className="wb-button wb-button--main"
                data-test-id="invitation-copy"
                onClick={() => void copyLink()}><CopyIcon /> {copied ? 'Copied' : 'Copy link'}</button>
        <button type="button"
                className="wb-button"
                onClick={onDismiss}>Dismiss link</button>
      </div>
    </div>
  );
}

function InvitationForm({ people, selected, disabled, onChange, onSubmit }: {
  people: ISitePeople; selected: readonly string[]; disabled: boolean;
  onChange: (roleIds: string[]) => void; onSubmit: () => void;
}): ReactElement {
  return (
    <form className="wb-access__invite-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (selected.length) onSubmit();
          }}>
      <label className="wb-access__field wb-access__invite-select">
        Roles to offer
        <Select multiple
                searchable
                className="wb-input"
                ariaLabel="Roles to offer"
                placeholder="Choose one or more roles…"
                searchPlaceholder="Search roles…"
                value={selected}
                disabled={disabled}
                options={people.roles.map((role) => ({ value: role.id, label: role.title }))}
                onChange={onChange} />
      </label>
      <button type="submit"
              className="wb-button wb-button--main"
              disabled={disabled || !selected.length}>Create invitation</button>
    </form>
  );
}

function InvitationRows({ list, people, disabled, onAskRevoke }: {
  list: IInvitationList; people: ISitePeople; disabled: boolean; onAskRevoke: (invite: IInvitationShown) => void;
}): ReactElement {
  if (!list.invitations.length) return <p className="wb-access__note">No invitations yet.</p>;
  return (
    <div className="wb-table-wrap">
      <table className="wb-data-table"
             aria-label="Project invitations"
             data-test-id="invitations-table">
        <thead>
          <tr>
            <th style={{ width: '16%' }}>Status</th>
            <th>Roles</th>
            <th style={{ width: '24%' }}>Expires</th>
            <th className="wb-data-table__col-actions">Actions</th>
          </tr>
        </thead>
        <tbody>
          {list.invitations.map((invite) => (
            <tr key={invite.id}
                data-test-id="invitation-row"
                data-state={invite.state}>
              <td>
                <span className={`wb-pill ${invitationStatus[invite.state].className}`}>{invitationStatus[invite.state].title}</span>
              </td>
              <td>
                <ul className="wb-access__roles"
                    aria-label="Roles offered">
                  {invite.roleIds.map((id) => (
                    <li className="wb-chip wb-chip--role"
                        key={id}>{people.roles.find((role) => role.id === id)?.title ?? id}</li>
                  ))}
                </ul>
              </td>
              <td>
                {invite.state === 'pending'
                  ? <InvitationExpiry expiresAtMs={invite.expiresAtMs} />
                  : <span className="wb-access__note">—</span>}
              </td>
              <td className="wb-data-table__col-actions">
                <div className="wb-row-actions">
                  {invite.state === 'pending' ? (
                    <button type="button"
                            className="wb-icon-btn wb-icon-btn--danger"
                            aria-label="Revoke invitation"
                            title="Revoke invitation"
                            disabled={disabled}
                            data-test-id="invitation-revoke"
                            onClick={() => onAskRevoke(invite)}>
                      <TrashIcon />
                    </button>
                  ) : null}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function useInvitationsController({ path, people, reloadPeople }: {
  path: string | undefined; people: ISitePeople; reloadPeople(): Promise<ISitePeople | null>;
}) {
  const repository = useRef(new InvitationsRepository()).current;
  const [list, setList] = useState<IInvitationList | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [made, setMade] = useState<ICreatedInvitation | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<IInvitationShown | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  useEffect(() => {
    let active = true;
    if (path && people.assign) void repository.list(path).then(
      (next) => {
        if (active) setList(next);
      },
      () => {
        if (active) setProblem('Invitations could not be loaded.');
      },
    );
    return () => {
      active = false;
    };
  }, [path, repository, people.assign]);
  const mismatch = !list || list.revision !== people.revision || list.projectId !== people.projectId;
  const locked = busy || stale || mismatch;
  const refresh = async (invitePath: string): Promise<void> => {
    const [next, current] = await Promise.all([repository.list(invitePath), reloadPeople()]);
    setList(next);
    setStale(!current || current.projectId !== next.projectId || current.revision !== next.revision);
  };
  const reload = async (): Promise<void> => {
    if (!path) return;
    setBusy(true);
    try {
      await refresh(path);
      setSelected([]);
      setRevokeTarget(null);
      setProblem(null);
    } catch (error) {
      setProblem(Errors.toError(error).message || 'Invitations could not be reloaded.');
    } finally {
      setBusy(false);
    }
  };
  const change = async (send: () => Promise<void>): Promise<void> => {
    if (!path || locked) return;
    setBusy(true);
    setProblem(null);
    try {
      await send();
      setSelected([]);
      await refresh(path);
    } catch (error) {
      setProblem(Errors.toError(error).message || 'The invitation request did not finish.');
      setStale(true);
    } finally {
      setRevokeTarget(null);
      setBusy(false);
    }
  };
  return { repository, list, selected, setSelected, made, setMade, revokeTarget, setRevokeTarget, problem, busy, needsReload: !busy && (stale || mismatch), locked, reload, change };
}

function InvitationNotice({ problem, needsReload, busy, onReload }: {
  problem: string | null; needsReload: boolean; busy: boolean; onReload: () => void;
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

/** Mutations use the displayed revision and refresh both lists before unlocking the next action. */
export function InvitationsView({ people, reloadPeople }: { people: ISitePeople; reloadPeople(): Promise<ISitePeople | null> }): ReactElement | null {
  const { info } = useHostDescription();
  const path = info?.capabilities.invitations;
  const state = useInvitationsController({ path, people, reloadPeople });
  if (!path || !people.assign) return null;
  return (
    <section className="wb-panel wb-section wb-access__invitations"
             aria-busy={state.busy}
             data-frozen={state.busy || undefined}
             data-test-id="project-invitations">
      <div className="wb-access__panel-bar">
        <div className="wb-access__panel-head">
          <h2 className="wb-panel__title">Invitations</h2>
          <p className="wb-panel__lead">Create a one-time link that grants the selected roles to the person who accepts it.</p>
        </div>
        {state.busy ? <span className="wb-access__note"
                            role="status">Working…</span> : !state.needsReload && !state.problem ? (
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
                            needsReload={state.needsReload}
                            busy={state.busy}
                            onReload={() => void state.reload()} />
          {state.list ? (
            <>
              <InvitationForm people={people}
                              selected={state.selected}
                              disabled={state.locked}
                              onChange={state.setSelected}
                              onSubmit={() => void state.change(async () => state.setMade(await state.repository.create(path, people.revision, state.selected)))} />
              <InvitationRows list={state.list}
                              people={people}
                              disabled={state.locked}
                              onAskRevoke={state.setRevokeTarget} />
            </>
          ) : null}
        </>
      ) : (
        <WorkbenchSkeleton variant="table"
                           rows={3}
                           label="Loading invitations" />
      )}
      <ConfirmDialog open={Boolean(state.revokeTarget)}
                     title="Revoke invitation?"
                     description="Anyone holding this one-time link will no longer be able to accept it."
                     confirmLabel="Revoke invitation"
                     tone="danger"
                     busy={state.busy}
                     testId="invitation-revoke-dialog"
                     onConfirm={() => {
                       if (state.revokeTarget) void state.change(() => state.repository.revoke(path, people.revision, state.revokeTarget!.id));
                     }}
                     onCancel={() => {
                       if (!state.busy) state.setRevokeTarget(null);
                     }} />
    </section>
  );
}
