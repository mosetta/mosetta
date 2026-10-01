// The table block's text: a row per line, cells split by `|` — an escaped `\|` stays in its cell,
// blank lines are no rows, cells are trimmed.
import { describe, expect, it } from 'vitest';
import { tableRows } from '../../ui-kit-react/modules/table/tableCommon';

describe('table rows', () => {
  it('lines become rows, pipes split cells, an escaped pipe stays', () => {
    expect(tableRows('A | B | C\n\n **x** | a \\| b |  \n')).toEqual([
      ['A', 'B', 'C'],
      ['**x**', 'a | b', ''],
    ]);
    expect(tableRows('')).toEqual([]);
  });
});
