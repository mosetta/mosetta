// Table node: rows of cells, written as text — a row per line, cells split by `|` — so the whole
// table is one setting a translator (or i18n) takes at once. The first row may name the columns.
// It scrolls sideways on a narrow screen instead of squeezing its columns.
import { defineComponentModule, useSettings, useStyler } from '@mosetta/react';
import { Inline } from '@mosetta/ui';
import '@mosetta/ui/inline.css';
import { ITableSettings, tableRows } from './tableCommon';
import './table.styles.css';

export default defineComponentModule<ITableSettings>({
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
