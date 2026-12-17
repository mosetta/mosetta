// Pure sorting utilities for DataTable (stable sort, numeric/string comparison, asc -> desc -> none cycle).

export type TDataTableSortDirection = 'asc' | 'desc';

export interface IDataTableSort {
  readonly key: string;
  readonly direction: TDataTableSortDirection;
}

export type TSortScalar = string | number | null | undefined;

function compareValues(a: TSortScalar, b: TSortScalar): number {
  const aMissing = a === null || a === undefined || a === '';
  const bMissing = b === null || b === undefined || b === '';
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

/** Pure helper class encapsulating DataTable sort transitions and stable row ordering. */
export class DataTableModel {
  static nextSort(current: IDataTableSort | null, columnKey: string): IDataTableSort | null {
    if (!current || current.key !== columnKey) return { key: columnKey, direction: 'asc' };
    if (current.direction === 'asc') return { key: columnKey, direction: 'desc' };
    return null;
  }

  static sortRows<TRow>(
    rows: readonly TRow[],
    sort: IDataTableSort | null,
    getValue?: (row: TRow) => TSortScalar,
  ): readonly TRow[] {
    if (!sort || !getValue) return rows;
    const factor = sort.direction === 'asc' ? 1 : -1;
    return rows
      .map((row, index) => ({ row, index, value: getValue(row) }))
      .sort((left, right) => {
        const cmp = compareValues(left.value, right.value);
        if (cmp !== 0) return cmp * factor;
        return left.index - right.index;
      })
      .map((entry) => entry.row);
  }
}
