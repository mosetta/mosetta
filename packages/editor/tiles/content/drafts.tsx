// DRAFT BUILDS AND THE LOOK WITH THEM (ADR-0076), in the workbench's Distributions: a palette's
// drafts — builds that are no release, the last ten — each block of one turned on in this browser's
// LOOK, by its name: every page of the site (the canvas included) shows the draft's block wherever
// it names the block, at any version. The look is the browser's — the host keeps it in a cookie —
// and a link to it opens it for anybody, for a week, without signing in.
//
// The rules are the content model's (@mosetta/content/preview): `acme.button:12` — a block from
// draft #12, `acme:12` — every block of it. One rule per block: a block turned on from another
// draft leaves the one it was on from; a whole draft leaves every rule of its palette.
import { useCallback, useEffect, useState } from 'react';
import { parsePreviewOverride, PREVIEW_LOOK_PATH, previewOverrideKey } from '@mosetta/content/preview';
import type { IOverrideRule } from '@mosetta/content/preview';
import { useDi } from '@mosetta/react';
import { DI_CONTAINER_TOKEN } from '@mosetta/di';
import { noticesOf } from './editingNotices';
import type { IPaletteDraft } from './contentCommon';

/** how long the area waits for the look as it is now before it thaws anyway */
const THAW_MS = 6000;

export interface ILook {
  /** the rules on in this browser, or none */
  readonly rules: readonly IOverrideRule[];
  /** a change is under way: the area does not take clicks until the look is read again */
  readonly busy: boolean;
  /** the look as asked — none: off */
  set(rules: readonly IOverrideRule[]): void;
}

/** the look of this browser, as the host keeps it — read, and changed (an editor's) */
export function useLook(): ILook {
  const [rules, setRules] = useState<readonly IOverrideRule[]>([]);
  const [busy, setBusy] = useState(false);
  const notices = noticesOf(useDi(DI_CONTAINER_TOKEN));
  const read = useCallback(async (): Promise<void> => {
    const res = await fetch(PREVIEW_LOOK_PATH, { cache: 'no-store' });
    const { override } = res.ok ? await res.json() as { override?: unknown } : { override: null };
    setRules(parsePreviewOverride(typeof override === 'string' ? override : null)?.rules ?? []);
  }, []);
  useEffect(() => {
    void read().catch(() => undefined);
  }, [read]);
  const set = useCallback((next: readonly IOverrideRule[]) => {
    setBusy(true);
    const key = previewOverrideKey(next);
    const asked = key
      ? fetch(PREVIEW_LOOK_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ previewOverride: key }) })
      : fetch(PREVIEW_LOOK_PATH, { method: 'DELETE' });
    // thawed when the look is read again — or at once, when the change failed (nothing moved)
    const thaw = setTimeout(() => setBusy(false), THAW_MS);
    asked
      .then(async (res) => {
        if (!res.ok) throw new Error(`look: ${res.status}`);
        await read();
      })
      .catch(() => notices?.show('refuse', 'Could not change the look — try again'))
      .finally(() => {
        clearTimeout(thaw);
        setBusy(false);
      });
  }, [read, notices]);
  return { rules, busy, set };
}

const ruleLabel = (rule: IOverrideRule): string => `${rule.namespace}${rule.tile ? `.${rule.tile}` : ''} ← #${rule.draft}`;

/** whether a block of a palette is on from a draft — by its own rule or its draft's whole one */
const isOn = (rules: readonly IOverrideRule[], palette: string, block: string, draft: number): boolean => rules
  .some((r) => r.namespace === palette && r.draft === draft && (r.tile === block || r.tile === null));

/** the rules with one block of a palette turned on from a draft, or off */
export function withBlock(rules: readonly IOverrideRule[], palette: string, block: string, draft: IPaletteDraft, on: boolean): IOverrideRule[] {
  const whole = rules.find((r) => r.namespace === palette && r.tile === null);
  // a whole draft turned partly off becomes its other blocks, one by one
  const spread = whole && !on && whole.draft === draft.n
    ? draft.blocks.filter((b) => b !== block).map((b) => ({ namespace: palette, tile: b, draft: draft.n }))
    : [];
  const kept = rules.filter((r) => r.namespace !== palette || (r.tile !== null && r.tile !== block));
  return [...kept, ...spread, ...(on ? [{ namespace: palette, tile: block, draft: draft.n }] : [])];
}

/** the rules with every block of a draft on (none other of its palette), or the draft's whole rule off */
export function withDraft(rules: readonly IOverrideRule[], palette: string, draft: number, on: boolean): IOverrideRule[] {
  if (on) return [...rules.filter((r) => r.namespace !== palette), { namespace: palette, tile: null, draft }];
  return rules.filter((r) => !(r.namespace === palette && r.tile === null && r.draft === draft));
}

/** a link to the site with the look, made by the host: anybody, a week, no sign-in */
async function lookLink(rules: readonly IOverrideRule[]): Promise<string> {
  const res = await fetch('/__mosetta__/preview/share', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ previewOverride: previewOverrideKey(rules), path: '/', hours: 168 }),
  });
  if (!res.ok) throw new Error(`share: ${res.status}`);
  const { url } = await res.json() as { url?: unknown };
  if (typeof url !== 'string') throw new Error('share: no link');
  return url;
}

/** the look on in this browser: its rules, each to take off; a link to it; off */
export function LookPanel({ look }: { look: ILook }) {
  const notices = noticesOf(useDi(DI_CONTAINER_TOKEN));
  if (!look.rules.length) return null;
  const share = () => {
    const clipboard = typeof window === 'undefined' ? undefined : window.navigator.clipboard;
    if (!clipboard?.writeText) {
      notices?.show('link', 'Copying is not available here');
      return;
    }
    const link = lookLink(look.rules);
    const copied = typeof ClipboardItem !== 'undefined' && typeof clipboard.write === 'function'
      ? clipboard.write([new ClipboardItem({ 'text/plain': link.then((t) => new Blob([t], { type: 'text/plain' })) })]).catch(async () => clipboard.writeText(await link))
      : link.then((t) => clipboard.writeText(t));
    copied
      .then(() => notices?.show('link', 'Link copied — the site with these draft blocks, for anyone, for a week'))
      .catch(() => notices?.show('link', 'Could not make the link'));
  };
  return (
    <div className="distributions__look"
         data-test-id="look-panel"
         data-frozen={look.busy || undefined}
         aria-busy={look.busy || undefined}>
      <div className="distributions__look-head">
        <span className="distributions__look-title">Draft blocks on in this browser</span>
        {look.busy ? <span className="distributions__look-working">Working…</span> : null}
        <span className="distributions__look-actions">
          <button type="button"
                  className="distributions__look-button"
                  data-test-id="look-share"
                  data-tooltip="Copy a link to the site with these draft blocks — it opens for anyone, for a week, without signing in"
                  onClick={share}>Share link</button>
          <button type="button"
                  className="distributions__look-button"
                  data-test-id="look-off"
                  data-tooltip="Show every block of the site as released again, here and in the canvas"
                  onClick={() => look.set([])}>Turn off</button>
        </span>
      </div>
      <div className="distributions__look-rules">
        {look.rules.map((rule) => (
          <span key={ruleLabel(rule)}
                className="distributions__look-rule"
                data-test-id="look-rule"
                data-rule={previewOverrideKey([rule])}>
            {ruleLabel(rule)}
            <button type="button"
                    className="distributions__look-remove"
                    aria-label={`Take ${ruleLabel(rule)} off`}
                    data-tooltip="Take this block (or draft) off the look"
                    onClick={() => look.set(look.rules.filter((r) => r !== rule))}>×</button>
          </span>
        ))}
      </div>
    </div>
  );
}

const ago = (at: string): string => {
  const minutes = Math.round((Date.now() - Date.parse(at)) / 60_000);
  if (!Number.isFinite(minutes)) return '';
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 60 / 24)} d ago`;
};

/** a palette's drafts, newest first: one opened, its blocks each turned on in the look, or all of them */
export function PaletteDrafts({ palette, drafts, look }: { palette: string; drafts: readonly IPaletteDraft[]; look: ILook }) {
  const [openedN, setOpenedN] = useState<number | null>(drafts[0]?.n ?? null);
  const opened = drafts.find((d) => d.n === openedN) ?? null;
  const whole = (n: number) => look.rules.some((r) => r.namespace === palette && r.tile === null && r.draft === n);
  return (
    <section className="distributions__drafts"
             data-test-id="palette-drafts"
             data-frozen={look.busy || undefined}
             aria-busy={look.busy || undefined}>
      <h2 className="distributions__drafts-heading">Drafts</h2>
      <p className="distributions__drafts-lead">Builds that are no release: turn a block on to see the site with it — every page that has the block, here and in the canvas, in this browser only.</p>
      <div className="distributions__draft-list">
        {drafts.map((d) => (
          <button key={d.n}
                  type="button"
                  className="distributions__draft"
                  data-test-id="palette-draft"
                  data-draft={d.n}
                  data-opened={d.n === openedN || undefined}
                  onClick={() => setOpenedN(d.n)}>
            <span className="distributions__draft-n">{`#${d.n}`}</span>
            <span className="distributions__draft-meta">{`${d.version} · ${ago(d.at)}`}</span>
          </button>
        ))}
      </div>
      {opened ? (
        <div className="distributions__draft-blocks"
             data-test-id="draft-blocks">
          <div className="distributions__draft-blocks-head">
            <span>{`Draft #${opened.n} · ${opened.version} · ${opened.blocks.length} ${opened.blocks.length === 1 ? 'block' : 'blocks'}`}</span>
            <button type="button"
                    className="distributions__look-button"
                    data-test-id="draft-override-all"
                    data-on={whole(opened.n) || undefined}
                    data-tooltip={whole(opened.n) ? 'Show this palette\'s blocks as released again' : 'Show every block of this draft on the site, in place of the released ones'}
                    onClick={() => look.set(withDraft(look.rules, palette, opened.n, !whole(opened.n)))}>
              {whole(opened.n) ? 'All on — turn off' : 'Turn all on'}
            </button>
          </div>
          {opened.blocks.map((block) => {
            const on = isOn(look.rules, palette, block, opened.n);
            return (
              <label key={block}
                     className="distributions__draft-block"
                     data-test-id="draft-block"
                     data-block={block}
                     data-on={on || undefined}
                     data-tooltip={on ? 'The site shows this block from the draft — untick to show it as released' : 'Show this block from the draft wherever the site has it'}>
                <input type="checkbox"
                       data-test-id="draft-block-toggle"
                       checked={on}
                       onChange={(e) => look.set(withBlock(look.rules, palette, block, opened, e.target.checked))} />
                <span>{block}</span>
              </label>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
