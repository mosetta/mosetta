/**
 * @doc Table
 *
 * Rows of cells written as one text: a row per line, cells split by `|`, the first row naming the
 * columns if so told. One string holds the whole table, so it is translated — or linked to a
 * translation — whole, like a paragraph. Each cell takes a text's inline marks — **bold**,
 * *italic*, `code`, [link](url). On a narrow screen the table scrolls sideways instead of
 * squeezing its columns. It holds no other blocks; its rules take the theme's border colour.
 */

/**
 * @topic Writing the rows
 *
 * Each line is a row; `|` splits it into cells, and the cells are trimmed, so spaces around the
 * bars are free. Blank lines are skipped. The table is as wide as its longest row: a shorter row
 * is padded with empty cells at its end. To put a bar inside a cell, write `\|`. With `header` on,
 * the first row renders as the header row; off, every row is a plain row. A new table starts with
 * a three-row sample to replace.
 */

/**
 * @topic Restyling
 *
 * Three parts: `root` — the table; `head` — every header cell; `cell` — every body cell. Cells
 * are left-aligned and top-aligned, with a bottom rule in the theme's border colour. A style on
 * `cell` changes every cell alike: there is no styling of one column or row.
 */

// Table node: rows of cells, written as text — a row per line, cells split by `|` — so the whole
// table is one setting a translator (or i18n) takes at once. The first row may name the columns.
// It scrolls sideways on a narrow screen instead of squeezing its columns.
import { defineComponentSide, useSettings, useStyler } from '@mosetta/react';
import { Inline } from '@mosetta/ui';
import '@mosetta/ui/inline.css';
import { ITableSettings, tableRows } from './tableCommon';
import './table.styles.css';

export default defineComponentSide<ITableSettings>({
  Component() {
    const styler = useStyler();
    const { text, header } = useSettings<ITableSettings>();
    const rows = tableRows(text ?? '');
    const head = header ? rows[0] ?? null : null;
    const body = header ? rows.slice(1) : rows;
    const width = Math.max(0, ...rows.map((r) => r.length));
    const cells = (row: readonly string[]) => Array.from({ length: width }, (_, i) => row[i] ?? '');
    return (
      <div className="ui-table-scroll">
        <table {...styler.part('root')}
               className="ui-table">
          {head ? (
            <thead>
              <tr>
                {cells(head).map((cell, i) => (
                  <th key={i}
                      {...styler.part('head')}
                      className="ui-table__head"><Inline text={cell} /></th>
                ))}
              </tr>
            </thead>
          ) : null}
          <tbody>
            {body.map((row, r) => (
              <tr key={r}>
                {cells(row).map((cell, i) => (
                  <td key={i}
                      {...styler.part('cell')}
                      className="ui-table__cell"><Inline text={cell} /></td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  },
  // may be linked to a provider (i18n) instead of holding the text itself
  bindable: { text: 'text' },
  defaultSettings() {
    return {
      text: 'Situation | Past simple | Present perfect\nFinished time | **I went** to Lisbon **last year**. | —\nExperience | — | **I have been** to Lisbon.',
      header: true,
    };
  },
});
