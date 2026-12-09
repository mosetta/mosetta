/**
 * @doc Section
 *
 * A band across the whole width of the page — its own background, its own height — with the
 * content held in a column in the middle. A page is a stack of sections: a hero, a feature list, a
 * call to action, each with a background of its own. It has no words or settings of its own: the
 * child blocks are the content, and the styles shape the band and the column.
 */

/**
 * @topic Band and column
 *
 * Two parts: `root` — the band, full width, with 48px of vertical padding by default; `inner` —
 * the content column, centred, up to 1120px wide with 24px of side padding. A background colour
 * goes on the band; the column's `maxWidth` and `padding` set how wide the content runs. Child
 * blocks stack down the column in order; put a {@link columns} or a {@link stack} inside to lay
 * them out otherwise. Both parts take a `mobile` state for a narrow screen.
 */

// Section node: a band across the whole width of the page — its own background, its own height —
// with the content held in a column in the middle. A page is a stack of sections: a hero, a list,
// a call to action. The band and the column are styled apart (the styler's `root` and `inner`).
import { defineComponentSide, useChildren, useIsPreviewMode, useStyler } from '@mosetta/react';
import { ISectionSettings } from './sectionCommon';
import './section.styles.css';

export default defineComponentSide<ISectionSettings>({
  Component() {
    const styler = useStyler();
    const children = useChildren({ max: 'many' });
    const preview = useIsPreviewMode();
    const empty = !children || (Array.isArray(children) && children.length === 0);
    return (
      <section {...styler.part('root')}
               className="ui-section">
        <div {...styler.part('inner')}
             className="ui-section__inner">
          {preview && empty ? <div className="ui-section__placeholder">Section — drop blocks here</div> : children}
        </div>
      </section>
    );
  },
  defaultSettings() {
    return {};
  },
});
