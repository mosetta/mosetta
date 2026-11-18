// Project notes on Home use the scoped Root metadata port. The form keeps its saved target
// and revision; a conflict preserves the draft until the person reloads the baseline.
import { useEffect, useState } from 'react';
import { useServerActionCall } from '@mosetta/react/server-action';
import { NOTES_MAX } from '@mosetta/content';
import { readNotesToken, writeNotesToken } from '../memory/memoryCommon';
import type { IManagedProjectNotes } from '@mosetta/content';
import { useSelectedScope } from '../workbench/selectedScope';

const whenOf = (at: string | null): string => {
  if (!at) return '';
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('en', { day: 'numeric', month: 'short' });
};

/** the notes card */
export function NotesCard() {
  const selectedScope = useSelectedScope();
  const read = useServerActionCall(readNotesToken);
  const write = useServerActionCall(writeNotesToken);
  const [notes, setNotes] = useState<IManagedProjectNotes | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [conflicted, setConflicted] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    read({}).then((answer) => {
      if (alive) {
        setNotes(answer.notes); setLoaded(true);
      }
    }, () => undefined);
    return () => {
      alive = false;
    };
  }, [read]);
  if (!loaded) return null;
  const shown = notes ?? { text: '', rev: 0, at: null, by: null };
  const save = async () => {
    if (draft === null) return;
    setSaving(true);
    setSaid(null);
    try {
      const written = await write({ target: notes?.target ?? null, ...(notes ? {} : { scopeId: selectedScope }), text: draft, rev: shown.rev });
      if (written.ok) {
        if (written.rev === undefined) {
          setConflicted(true);
          setSaid('Saved. Reload the revision before editing again.');
          return;
        }
        // This is the text just submitted, not a read of any previously hidden notes.
        setNotes({ target: written.target, scopeId: notes?.scopeId ?? selectedScope, text: draft.trim(), rev: written.rev, at: null, by: null });
        setDraft(null);
        setConflicted(false);
      } else if (written.code === 'CONFLICT') {
        setConflicted(true);
        setSaid('The notes changed. Reload their revision before saving; your text is still here.');
      } else {
        setSaid(written.message);
      }
    } catch (e) {
      setSaid((e as Error).message || 'the site could not be reached');
    } finally {
      setSaving(false);
    }
  };
  const editing = draft !== null;
  return (
    <div className={`workbench__home-fact workbench__home-notes${saving ? ' workbench__home-notes--frozen' : ''}`}
         data-test-id="workbench-home-notes"
         data-frozen={saving || undefined}
         aria-busy={saving || undefined}>
      <div className="workbench__home-notes-head">
        <span className="workbench__home-fact-label">
          about this project — every conversation with the assistant starts with it{saving ? ' · saving…' : ''}
        </span>
        {editing ? null : (
          <button type="button"
                  className="workbench__home-notes-edit"
                  data-test-id="workbench-home-notes-edit"
                  onClick={() => {
                    setDraft(shown.text);
                    setConflicted(false);
                    setSaid(null);
                  }}>
            Edit
          </button>
        )}
      </div>
      {editing ? (
        <>
          <textarea className="workbench__home-notes-input"
                    data-test-id="workbench-home-notes-input"
                    value={draft}
                    rows={12}
                    maxLength={NOTES_MAX}
                    aria-label="The project's notes"
                    onChange={(e) => setDraft(e.target.value)} />
          <div className="workbench__home-notes-actions">
            <span className="workbench__home-notes-count">{draft.length} / {NOTES_MAX}</span>
            <button type="button"
                    className="workbench__home-resource-action"
                    onClick={() => {
                      setDraft(null);
                      setSaid(null);
                    }}>
              Cancel
            </button>
            {conflicted ? <button type="button"
                                  className="workbench__button"
                                  onClick={() => {
                                    void read({}).then((answer) => {
                                      setNotes(answer.notes); setConflicted(false); setSaid('Revision reloaded. Review your text before saving.');
                                    });
                                  }}>Reload revision</button> : null}
            <button type="button"
                    className="workbench__button"
                    data-test-id="workbench-home-notes-save"
                    disabled={conflicted || draft.trim() === shown.text.trim()}
                    onClick={() => void save()}>
              Save
            </button>
          </div>
        </>
      ) : shown.text ? (
        <div className="workbench__home-notes-text"
             data-test-id="workbench-home-notes-text">
          {shown.text}
        </div>
      ) : (
        <p className="workbench__home-notes-empty">
          Nothing yet. The assistant writes down here what it learns and decides as you work — or write what it should know.
        </p>
      )}
      {said ? <span className="workbench__home-resource-failure">{said}</span> : null}
      {!editing && shown.by ? (
        <span className="workbench__home-notes-by">{`written by ${shown.by}${whenOf(shown.at) ? `, ${whenOf(shown.at)}` : ''}`}</span>
      ) : null}
    </div>
  );
}
