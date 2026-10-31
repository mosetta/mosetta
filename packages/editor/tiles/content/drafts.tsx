// A DRAFT BUILD in the workbench's Distributions (ADR-0076): a version of a palette that is no
// release — picked in the palette's version menu beside the released ones. It shows what it holds
// and leads to the site with it: a look at the site in a tab of its own (the tab's address names the
// drafts it shows, its corner menu changes them), every block of the draft or one. A page takes a
// draft's block in its own version menu (the page's draft keeps it).
import { lookOpenHref } from '@mosetta/content/preview';
import type { IPaletteDraft } from './contentCommon';

/** the address-menu value a draft is picked by — beside the released versions' own */
export const DRAFT_VERSION_PREFIX = 'draft-';

/** how a draft reads in a version menu: its version, its number, what it is for */
export const draftLabel = (draft: IPaletteDraft): string => `${draft.version} · draft ${draft.n}${draft.note ? ` — ${draft.note}` : ''}`;

const ago = (at: string): string => {
  const minutes = Math.round((Date.now() - Date.parse(at)) / 60_000);
  if (!Number.isFinite(minutes)) return '';
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 60 / 24)} d ago`;
};

/** a draft picked in its palette's version menu: what it holds, and the site with it in a new tab */
export function DraftVersion({ palette, draft }: { palette: string; draft: IPaletteDraft }) {
  return (
    <div className="distributions__draft"
         data-test-id="palette-draft"
         data-draft={draft.n}>
      <p className="distributions__draft-lead">
        {`A draft — built ${ago(draft.at)}, not released. Its blocks show where you ask for them: on the whole site in a tab of its own, or on one page — pick it in the block's version menu while you edit the page.`}
      </p>
      <a className="distributions__look-button"
         data-test-id="draft-look-all"
         data-tooltip="Open the site in a new tab with every block of this draft — its corner menu changes which drafts the tab shows"
         href={lookOpenHref('/', `${palette}:${draft.n}`)}
         target="_blank"
         rel="noreferrer">Look at the site with this draft ↗</a>
      <ul className="distributions__draft-blocks">
        {draft.blocks.map((block) => (
          <li key={block}
              className="distributions__draft-block"
              data-test-id="draft-block"
              data-block={block}>
            <span>{block}</span>
            <a className="distributions__draft-look"
               data-tooltip={`Open the site in a new tab with only ${block} from this draft`}
               href={lookOpenHref('/', `${palette}.${block}:${draft.n}`)}
               target="_blank"
               rel="noreferrer">Look ↗</a>
          </li>
        ))}
      </ul>
    </div>
  );
}
