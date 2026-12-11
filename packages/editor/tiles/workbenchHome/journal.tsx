// The project's JOURNAL on Home: what was changed on the site and when — pages published,
// blocks released, its icon — written down as the assistant changed it, kept in the site's own
// database by the editor's memory module (memory.server.ts). Nothing to show: the card is not there.
import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { useServerActionCall } from '@mosetta/react/server-action';
import { readJournalToken } from '../memory/memoryCommon';
import type { IJournalEntry } from '../memory/memoryCommon';

const SHOWN = 8;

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

/** what changed lately */
export function JournalCard({ initialLoaded, initialEntries }: {
  readonly initialLoaded?: boolean;
  readonly initialEntries?: readonly IJournalEntry[];
} = {}): ReactElement | null {
  const read = useServerActionCall(readJournalToken, { scope: 'page' });
  const managedBySeed = initialLoaded !== undefined;
  const [entries, setEntries] = useState<readonly IJournalEntry[] | null>(() => (initialLoaded ? (initialEntries ?? []) : null));
  useEffect(() => {
    if (managedBySeed) {
      if (initialLoaded && initialEntries) setEntries(initialEntries);
      return undefined;
    }
    let alive = true;
    read({ limit: SHOWN }).then((answer) => alive && setEntries(answer.entries), () => undefined);
    return () => {
      alive = false;
    };
  }, [managedBySeed, initialLoaded, initialEntries, read]);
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
              {`${entry.source === 'assistant' ? `the assistant for ${entry.by.login}` : entry.by.login}\u00A0· ${agoOf(entry.at)}`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
