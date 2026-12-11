// Project notes on Home use the scoped Root metadata port. The form keeps its saved target
// and revision; a conflict preserves the draft until the person reloads the baseline.
import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { Errors } from '@mosetta/core';
import { useServerActionCall } from '@mosetta/react/server-action';
import { NOTES_MAX } from '@mosetta/content';
import type { IManagedProjectNotes } from '@mosetta/content';
import { readNotesToken, writeNotesToken } from '../memory/memoryCommon';
import { useSelectedScope } from '../workbench/selectedScope';

const whenOf = (at: string | null): string => {
  if (!at) return '';
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('en', { day: 'numeric', month: 'short' });
};

function NotesEditor({ draft, shownText, conflicted, onChange, onCancel, onReload, onSave }: {
  draft: string;
  shownText: string;
  conflicted: boolean;
  onChange: (value: string) => void;
  onCancel: () => void;
  onReload: () => void;
  onSave: () => void;
}): ReactElement {
  return (
    <>
      <textarea className="workbench__home-notes-input"
                data-test-id="workbench-home-notes-input"
                value={draft}
                rows={12}
                maxLength={NOTES_MAX}
                aria-label="The project's notes"
                onChange={(e) => onChange(e.target.value)} />
      <div className="workbench__home-notes-actions">
        <span className="workbench__home-notes-count">{draft.length} / {NOTES_MAX}</span>
        <button type="button"
                className="workbench__home-resource-action"
                onClick={onCancel}>
          Cancel
        </button>
        {conflicted ? (
          <button type="button"
                  className="workbench__button"
                  onClick={onReload}>Reload revision</button>
        ) : null}
        <button type="button"
                className="workbench__button"
                data-test-id="workbench-home-notes-save"
                disabled={conflicted || draft.trim() === shownText.trim()}
                onClick={onSave}>
          Save
        </button>
      </div>
    </>
  );
}

function NotesDisplay({ text }: { text: string }): ReactElement {
  if (text) {
    return (
      <div className="workbench__home-notes-text"
           data-test-id="workbench-home-notes-text">
        {text}
      </div>
    );
  }
  return (
    <p className="workbench__home-notes-empty">
      Nothing yet. The assistant writes down here what it learns and decides as you work — or write what it should know.
    </p>
  );
}

function useNotesController(selectedScope: string, seed?: { readonly loaded: boolean; readonly notes: IManagedProjectNotes | null }) {
  const read = useServerActionCall(readNotesToken, { scope: 'page' });
  const write = useServerActionCall(writeNotesToken, { scope: 'page' });
  const [notes, setNotes] = useState<IManagedProjectNotes | null>(() => (seed?.loaded ? seed.notes : null));
  const [loaded, setLoaded] = useState(() => Boolean(seed?.loaded));
  const [conflicted, setConflicted] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const managedBySeed = seed !== undefined;
  const seedLoaded = seed?.loaded ?? false;
  const seedNotes = seed?.notes ?? null;
  useEffect(() => {
    if (managedBySeed) {
      if (!seedLoaded) return undefined;
      setNotes(seedNotes);
      setLoaded(true);
      return undefined;
    }
    let alive = true;
    read({}).then((answer) => {
      if (alive) {
        setNotes(answer.notes);
        setLoaded(true);
      }
    }, () => undefined);
    return () => {
      alive = false;
    };
  }, [managedBySeed, seedLoaded, seedNotes, read]);
  const shown = notes ?? { text: '', rev: 0, at: null, by: null };
  const save = async (): Promise<void> => {
    if (draft === null) return;
    setSaving(true);
    setSaid(null);
    try {
      const written = await write({ target: notes?.target ?? null, ...(notes ? {} : { scopeId: selectedScope }), text: draft, rev: shown.rev });
      if (written.ok && written.rev !== undefined) {
        setNotes({ target: written.target, scopeId: notes?.scopeId ?? selectedScope, text: draft.trim(), rev: written.rev, at: null, by: null });
        setDraft(null);
        setConflicted(false);
      } else if (written.ok) {
        setConflicted(true);
        setSaid('Saved. Reload the revision before editing again.');
      } else if (written.code === 'CONFLICT') {
        setConflicted(true);
        setSaid('The notes changed. Reload their revision before saving; your text is still here.');
      } else {
        setSaid(written.message);
      }
    } catch (error) {
      setSaid(Errors.toError(error).message || 'the site could not be reached');
    } finally {
      setSaving(false);
    }
  };
  const reloadRevision = (): void => {
    void read({}).then((answer) => {
      setNotes(answer.notes);
      setConflicted(false);
      setSaid('Revision reloaded. Review your text before saving.');
    });
  };
  return { loaded, shown, conflicted, setConflicted, draft, setDraft, saving, said, setSaid, save, reloadRevision };
}

/** the notes card */
export function NotesCard({ initialLoaded, initialNotes }: {
  readonly initialLoaded?: boolean;
  readonly initialNotes?: IManagedProjectNotes | null;
} = {}): ReactElement | null {
  const selectedScope = useSelectedScope();
  const seed = initialLoaded !== undefined ? { loaded: initialLoaded, notes: initialNotes ?? null } : undefined;
  const state = useNotesController(selectedScope, seed);
  if (!state.loaded) return null;
  const editing = state.draft !== null;
  const when = whenOf(state.shown.at);
  return (
    <div className={`workbench__home-fact workbench__home-notes${state.saving ? ' workbench__home-notes--frozen' : ''}`}
         data-test-id="workbench-home-notes"
         data-frozen={state.saving || undefined}
         aria-busy={state.saving || undefined}>
      <div className="workbench__home-notes-head">
        <span className="workbench__home-fact-label">
          about this project — every conversation with the assistant starts with it{state.saving ? '\u00A0· saving…' : ''}
        </span>
        {editing ? null : (
          <button type="button"
                  className="workbench__home-notes-edit"
                  data-test-id="workbench-home-notes-edit"
                  onClick={() => {
                    state.setDraft(state.shown.text);
                    state.setConflicted(false);
                    state.setSaid(null);
                  }}>
            Edit
          </button>
        )}
      </div>
      {editing ? (
        <NotesEditor draft={state.draft!}
                     shownText={state.shown.text}
                     conflicted={state.conflicted}
                     onChange={state.setDraft}
                     onCancel={() => {
                       state.setDraft(null);
                       state.setSaid(null);
                     }}
                     onReload={state.reloadRevision}
                     onSave={() => void state.save()} />
      ) : (
        <NotesDisplay text={state.shown.text} />
      )}
      {state.said ? <span className="workbench__home-resource-failure">{state.said}</span> : null}
      {!editing && state.shown.by ? (
        <span className="workbench__home-notes-by">{`written by ${state.shown.by}${when ? `, ${when}` : ''}`}</span>
      ) : null}
    </div>
  );
}
