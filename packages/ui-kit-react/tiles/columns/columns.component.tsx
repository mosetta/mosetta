/**
 * @doc Columns
 *
 * Its child blocks side by side, one column each, as wide as the template says: two equal
 * columns, a wide one beside a narrow one, three in a row. On a narrow screen (640px and under)
 * the columns stand one under another unless told to stay in a row. A hero of words beside a
 * picture, a footer of link groups, a row of cards. It has no words of its own and needs no theme.
 */

/**
 * @topic How children fill the columns
 *
 * Each child takes the next column of the template, in order: with `1fr 1fr` the first child is
 * the left column and the second the right. A child beyond the last column starts a new row with
 * the same widths; a template with more columns than children leaves the rest empty. To put
 * several blocks into one column, place a {@link stack} there and put them inside it. `align`
 * lines up columns of different heights; `stretch` makes each as tall as the tallest, which keeps
 * a row of cards even.
 */

/**
 * @pitfall A template or gap it cannot read
 *
 * The template takes plain grid tracks only — numbers with units, `fr`, `auto`, `minmax()`,
 * `repeat()` — and the gap one number with a unit. Anything else is not rendered: the columns fall
 * back to two equal ones and the gap to 32px, with no error shown. If the columns look like the
 * default whatever you set, check the template for a stray character.
 */

/**
 * @topic Restyling
 *
 * One part, `root` — the grid itself: its background, padding and width, per state. The widths
 * and the gap are settings, not styles.
 */

// Columns node: its children side by side, each column as wide as the template says (`1fr 1fr`,
// `2fr 1fr`) — and, on a narrow screen, one under another. A hero of words and a picture, a
// footer of link groups.
import { defineComponentSide, useChildren, useIsPreviewMode, useSettings, useStyler } from '@mosetta/react';
import { cleanLength, cleanTemplate, IColumnsSettings } from './columnsCommon';
import './columns.styles.css';

function ColumnsPreviewPlaceholder() {
  return (
    <>
      <div className="ui-columns__placeholder">Column 1</div>
      <div className="ui-columns__placeholder">Column 2</div>
    </>
  );
}

export default defineComponentSide<IColumnsSettings>({
  Component() {
    const styler = useStyler();
    const { template, gap, align, stackOnMobile } = useSettings<IColumnsSettings>();
    const children = useChildren({ max: 'many' });
    const preview = useIsPreviewMode();
    const empty = !children || (Array.isArray(children) && children.length === 0);
    return (
      <div {...styler.part('root')}
           className="ui-columns"
           data-stack-on-mobile={stackOnMobile !== false ? '' : undefined}
           style={{ gridTemplateColumns: cleanTemplate(template ?? ''), gap: cleanLength(gap ?? ''), alignItems: align ?? 'start' }}>
        {preview && empty ? <ColumnsPreviewPlaceholder /> : children}
      </div>
    );
  },
  defaultSettings() {
    return { template: '1fr 1fr', gap: '32px', align: 'center', stackOnMobile: true };
  },
});
