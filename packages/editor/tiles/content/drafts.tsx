// A DRAFT BUILD in the workbench's Distributions: a channel revision of a palette that
// is no release — picked in the palette's version menu beside the released ones. It shows its
// source metadata (PR, MR, Agent, Local, CI), its blocks, and leads to the site with it.
import type { ReactElement } from 'react';
import { lookOpenHref } from '@mosetta/content/preview';
import type { IPaletteDraft, TPaletteDraftSource } from './contentCommon';

/** the address-menu value a draft is picked by — beside the released versions' own */
export const DRAFT_VERSION_PREFIX = 'draft-';

const SOURCE_BADGES: Readonly<Record<TPaletteDraftSource, string>> = {
  'github-pr': 'PR',
  'gitlab-mr': 'MR',
  agent: 'Agent',
  local: 'Local',
  ci: 'CI',
};

/** short human-readable badge for a draft channel's origin */
export const draftSourceBadge = (draft: IPaletteDraft): string => (draft.source ? SOURCE_BADGES[draft.source] ?? draft.source : '');

/** how a draft reads in a version menu: its source badge, channel, revision, version and summary */
export const draftLabel = (draft: IPaletteDraft): string => {
  const badge = draftSourceBadge(draft);
  const head = `${badge ? `${badge}\u00A0· ` : ''}${draft.channel || draft.id} v${draft.revision} (${draft.version})`;
  const summary = draft.title || draft.note;
  return summary ? `${head} — ${summary}` : head;
};

const ago = (at: string): string => {
  const minutes = Math.round((Date.now() - Date.parse(at)) / 60_000);
  if (!Number.isFinite(minutes)) return '';
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 60 / 24)} d ago`;
};

const safeHref = (url: string | undefined): string | null => {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    // fallback: malformed external URLs are omitted from the draft metadata link
    return null;
  }
};

/** a draft picked in its palette's version menu: what it holds, and the site with it in a new tab */
export function DraftVersion({ palette, draft }: { palette: string; draft: IPaletteDraft }): ReactElement {
  const badge = draftSourceBadge(draft);
  const externalUrl = safeHref(draft.url);
  const metaParts = [
    badge || null,
    `${draft.channel || draft.id}\u00A0· v${draft.revision}`,
    draft.branch ? `branch ${draft.branch}` : null,
    draft.actor ? `by ${draft.actor}` : null,
    ago(draft.at) || null,
  ].filter(Boolean);
  return (
    <div className="distributions__draft"
         data-test-id="palette-draft"
         data-draft={draft.id}
         data-channel={draft.channel}
         data-source={draft.source ?? undefined}>
      <p className="distributions__draft-lead">
        {draft.title || draft.note ? <strong>{draft.title || draft.note}</strong> : null}
        {draft.title || draft.note ? ' — ' : null}
        {metaParts.join('\u00A0· ')}
        {externalUrl ? (
          <>
            {'\u00A0· '}
            <a href={externalUrl}
               target="_blank"
               rel="noreferrer"
               data-test-id="draft-source-link">Open source&nbsp;↗</a>
          </>
        ) : null}
        {'. Not released: pick it in a block\'s version menu on a page draft, or preview the whole site in a new tab.'}
      </p>
      <a className="distributions__look-button"
         data-test-id="draft-look-all"
         data-tooltip="Open the site in a new tab with every block of this draft — its corner menu changes which drafts the tab shows"
         href={lookOpenHref('/', `${palette}:${draft.id}`)}
         target="_blank"
         rel="noreferrer">Look at the site with this draft&nbsp;↗</a>
      <ul className="distributions__draft-blocks">
        {draft.blocks.map((block) => (
          <li key={block}
              className="distributions__draft-block"
              data-test-id="draft-block"
              data-block={block}>
            <span>{block}</span>
            <a className="distributions__draft-look"
               data-tooltip={`Open the site in a new tab with only ${block} from this draft`}
               href={lookOpenHref('/', `${palette}.${block}:${draft.id}`)}
               target="_blank"
               rel="noreferrer">Look&nbsp;↗</a>
          </li>
        ))}
      </ul>
    </div>
  );
}
