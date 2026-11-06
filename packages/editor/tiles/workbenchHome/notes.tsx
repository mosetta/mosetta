// The project's NOTES on Home — its memory across conversations: what the site is and for whom, its
// tone and look, what was decided. The assistant starts every conversation with them and keeps them
// as it works; an editor reads and writes them here, where the host says it keeps them. A write names the revision
// it was read at: written meanwhile, the newer notes come back and the editor's own text stays put.
// A host that keeps none (a dev server) declares none: the card is not there.
import { useEffect, useState } from 'react';

const NOTES_MAX = 8_000;

interface INotes {
  readonly text: string;
  readonly rev: number;
  readonly at: string | null;
  readonly by: string | null;
}

const notesOf = (body: unknown): INotes | null => {
  const notes = (body as { notes?: Partial<INotes> } | null)?.notes;
  return notes && typeof notes.text === 'string' && typeof notes.rev === 'number'
    ? { text: notes.text, rev: notes.rev, at: notes.at ?? null, by: notes.by ?? null }
    : null;
};

const whenOf = (at: string | null): string => {
  if (!at) return '';
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('en', { day: 'numeric', month: 'short' });
};

/** the notes card — `path`: where the host keeps the project's notes */
export function NotesCard({ path }: { path: string }) {
  const [notes, setNotes] = useState<INotes | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(path, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        if (alive && res.ok) setNotes(notesOf(await res.json()));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [path]);
  if (!notes) return null;
  const save = async () => {
    if (draft === null) return;
    setSaving(true);
    setSaid(null);
    try {
      const res = await fetch(path, {
        method: 'PUT',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ text: draft, rev: notes.rev }),
      });
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      const fresh = notesOf(body);
      if (res.ok && fresh) {
        setNotes(fresh);
        setDraft(null);
      } else if (res.status === 409 && fresh) {
        // theirs come in under the editor's own text: saving again writes this text over them
        setNotes(fresh);
        setSaid(`${fresh.by ?? 'Somebody'} changed the notes meanwhile. Your text is still here — save again to put it over theirs, or cancel to read theirs.`);
      } else {
        setSaid(body?.error?.message ?? `the platform answered ${res.status}`);
      }
    } catch {
      setSaid('the platform could not be reached');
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
