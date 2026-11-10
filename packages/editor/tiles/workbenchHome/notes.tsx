// The project's NOTES on Home — its memory across conversations: what the site is and for whom, its
// tone and look, what was decided. The assistant starts every conversation with them and keeps them
// as it works; an editor reads and writes them here, through the editor's own memory module
// (memory.server.ts, kept in the site's content). A write names the revision it was read at: written
// meanwhile, the newer notes come back and the editor's own text stays put. Where the site's code
// cannot keep them (no content store), the card is not there.
import { useEffect, useState } from 'react';
import { useServerActionCall } from '@mosetta/react/server-action';
import { NOTES_MAX } from '../memory/memoryLogic';
import { readNotesToken, writeNotesToken } from '../memory/memoryCommon';
import type { INotes } from '../memory/memoryCommon';

const whenOf = (at: string | null): string => {
  if (!at) return '';
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('en', { day: 'numeric', month: 'short' });
};

/** the notes card */
export function NotesCard() {
  const read = useServerActionCall(readNotesToken);
  const write = useServerActionCall(writeNotesToken);
  const [notes, setNotes] = useState<INotes | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    read({}).then((answer) => alive && setNotes(answer.notes), () => undefined);
    return () => {
      alive = false;
    };
  }, [read]);
  if (!notes) return null;
  const save = async () => {
    if (draft === null) return;
    setSaving(true);
    setSaid(null);
    try {
      const written = await write({ text: draft, rev: notes.rev });
      if (written.ok) {
        setNotes(written.notes);
        setDraft(null);
      } else if (written.code === 'CONFLICT') {
        // theirs come in under the editor's own text: saving again writes this text over them
        setNotes(written.notes);
        setSaid(`${written.notes.by ?? 'Somebody'} changed the notes meanwhile. Your text is still here — save again to put it over theirs, or cancel to read theirs.`);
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
                    setDraft(notes.text);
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
            <button type="button"
                    className="workbench__button"
                    data-test-id="workbench-home-notes-save"
                    disabled={draft.trim() === notes.text.trim()}
                    onClick={() => void save()}>
              Save
            </button>
          </div>
        </>
      ) : notes.text ? (
        <div className="workbench__home-notes-text"
             data-test-id="workbench-home-notes-text">
          {notes.text}
        </div>
      ) : (
        <p className="workbench__home-notes-empty">
          Nothing yet. The assistant writes down here what it learns and decides as you work — or write what it should know.
        </p>
      )}
      {said ? <span className="workbench__home-resource-failure">{said}</span> : null}
      {!editing && notes.by ? (
        <span className="workbench__home-notes-by">{`written by ${notes.by}${whenOf(notes.at) ? `, ${whenOf(notes.at)}` : ''}`}</span>
      ) : null}
    </div>
  );
}
