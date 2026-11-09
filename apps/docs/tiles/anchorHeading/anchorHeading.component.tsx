/**
 * @doc Anchored heading
 *
 * A heading a link can land on: its words at one of four levels, like a heading of the tile kit,
 * with an `anchor` — the id a link names after `#`. A link to `#routing--specificity` on the same
 * page, or to `/core#routing--specificity` from another one, scrolls to the heading whose anchor is
 * `routing--specificity`; a `#` beside the words (shown under the pointer) is the link to copy. A
 * `badge` names the kind of part the heading opens — How to, Example, Pitfall — the way the
 * documentation marks them.
 */

/**
 * @pitfall One anchor per page
 *
 * Two headings with one anchor on a page leave a link to it landing on the first. The block does
 * not check its neighbours — whoever lays the page out keeps the anchors apart.
 */

// The heading of the documentation site: the typography of @mosetta/ui's Heading (the kit's look),
// an id, a permalink and a badge.
import { defineComponentSide, useSettings, useStyler } from '@mosetta/react';
import { Heading, Inline } from '@mosetta/ui';
import '@mosetta/ui/base.css';
import '@mosetta/ui/typography.css';
import '@mosetta/ui/inline.css';
import './anchorHeading.styles.css';
import { ANCHOR_RE, BADGE_WORDS } from './anchorHeadingCommon';
import type { IAnchorHeadingSettings } from './anchorHeadingCommon';

export default defineComponentSide<IAnchorHeadingSettings>({
  Component() {
    const styler = useStyler();
    const { text, level, anchor, badge } = useSettings<IAnchorHeadingSettings>();
    const id = typeof anchor === 'string' && ANCHOR_RE.test(anchor) ? anchor : undefined;
    const badgeWords = badge && badge !== 'none' ? BADGE_WORDS[badge] : null;
    return (
      <Heading {...styler.part('root')}
               id={id}
               className="dui-root docs-anchor-heading"
               level={level}>
        {badgeWords ? <span className={`docs-anchor-heading__badge docs-anchor-heading__badge--${badge}`}>{badgeWords}</span> : null}
        <span className="docs-anchor-heading__words"><Inline text={text} /></span>
        {id ? <a className="docs-anchor-heading__link"
                 href={`#${id}`}
                 aria-label="Link to this part">#</a> : null}
      </Heading>
    );
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { text: 'text' },
  defaultSettings() {
    return { text: 'Heading', level: 2, anchor: '', badge: 'none' };
  },
});
