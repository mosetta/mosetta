// The project's JOURNAL on Home (ADR-0081): what was changed on the site and when — pages published,
// blocks released, its icon — as the platform wrote it down when the assistant changed it. Nothing
// to show (none yet, or a dev server): the card is not there.
import { useEffect, useState } from 'react';

const SHOWN = 8;

interface IEntry {
  readonly at: string;
  readonly by: string;
  readonly source: string;
  readonly summary: string;
}

/** how long ago, in the workbench's words */
export function agoOf(at: string, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - new Date(at).getTime()) / 1000));
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(at).toLocaleDateString('en', { day: 'numeric', month: 'short' });
}

/** what changed lately — `path`: where the host keeps the journal */
export function JournalCard({ path }: { path: string }) {
  const [entries, setEntries] = useState<IEntry[] | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(`${path}?limit=${SHOWN}`, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as { entries?: IEntry[] } | null;
        if (alive && res.ok && Array.isArray(body?.entries)) setEntries(body.entries);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [path]);
  if (!entries?.length) return null;
  return (
    <div className="workbench__home-fact workbench__home-journal"
         data-test-id="workbench-home-journal">
      <span className="workbench__home-fact-label">changed lately — the assistant reads this too</span>
      <ul className="workbench__home-journal-list">
        {entries.map((entry) => (
          <li key={`${entry.at}:${entry.summary}`}
              className="workbench__home-journal-entry"
              data-test-id="workbench-home-journal-entry">
            <span className="workbench__home-journal-summary">{entry.summary}</span>
            <span className="workbench__home-journal-meta">
              {`${entry.source === 'assistant' ? `the assistant for ${entry.by}` : entry.by} · ${agoOf(entry.at)}`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
