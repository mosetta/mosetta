// Lightweight sortable DataTable with numeric alignment, row headers, and empty state.
import { useMemo, useState, type ReactElement, type ReactNode } from 'react';
import { ClassNames } from '../cn';
import { DataTableModel, type IDataTableSort, type TSortScalar } from '../dataTableModel';

export type TDataTableAlign = 'left' | 'right' | 'center';

export interface IDataTableColumn<TRow> {
  readonly key: string;
  readonly header: ReactNode;
  readonly align?: TDataTableAlign;
  readonly numeric?: boolean;
  readonly sortable?: boolean;
  readonly sortValue?: (row: TRow) => TSortScalar;
  readonly cell: (row: TRow, index: number) => ReactNode;
  readonly width?: string;
  readonly rowHeader?: boolean;
}

export interface IDataTableProps<TRow> {
  readonly columns: readonly IDataTableColumn<TRow>[];
  readonly rows: readonly TRow[];
  readonly rowKey: (row: TRow, index: number) => string;
  readonly rowDataAttrs?: (row: TRow, index: number) => Record<string, string | undefined>;
  readonly sort?: IDataTableSort | null;
  readonly defaultSort?: IDataTableSort | null;
  readonly onSortChange?: (next: IDataTableSort | null) => void;
  readonly empty?: ReactNode;
  readonly caption?: string;
  readonly compact?: boolean;
  readonly onRowClick?: (row: TRow, index: number) => void;
  readonly className?: string;
  readonly testId?: string;
}

function alignClass(column: IDataTableColumn<unknown>): string | undefined {
  if (column.numeric) return 'dui-table__cell--numeric';
  if (column.align === 'right') return 'dui-table__cell--right';
  if (column.align === 'center') return 'dui-table__cell--center';
  return undefined;
}

function ariaSortFor(sort: IDataTableSort | null, columnKey: string): 'ascending' | 'descending' | 'none' {
  if (sort?.key !== columnKey) return 'none';
  return sort.direction === 'asc' ? 'ascending' : 'descending';
}

function sortGlyph(sort: IDataTableSort | null, columnKey: string): string {
  if (sort?.key !== columnKey) return '↕';
  return sort.direction === 'asc' ? '↑' : '↓';
}

function TableHeadRow<TRow>({
  columns,
  activeSort,
  testId,
  onToggleSort,
}: {
  readonly columns: readonly IDataTableColumn<TRow>[];
  readonly activeSort: IDataTableSort | null;
  readonly testId?: string;
  readonly onToggleSort: (columnKey: string) => void;
}): ReactElement {
  return (
    <tr>
      {columns.map((col) => {
        const sortable = Boolean(col.sortable);
        const cellAlign = alignClass(col as IDataTableColumn<unknown>);
        return (
          <th key={col.key}
              scope="col"
              className={cellAlign}
              style={col.width ? { width: col.width } : undefined}
              aria-sort={sortable ? ariaSortFor(activeSort, col.key) : undefined}>
            {sortable ? (
              <button type="button"
                      className="dui-table__sort-btn"
                      data-sort-dir={activeSort?.key === col.key ? activeSort.direction : undefined}
                      data-test-id={testId ? `${testId}-sort-${col.key}` : undefined}
                      onClick={() => onToggleSort(col.key)}>
                <span>{col.header}</span>
                <span className="dui-table__sort-indicator"
                      aria-hidden="true">
                  {sortGlyph(activeSort, col.key)}
                </span>
              </button>
            ) : col.header}
          </th>
        );
      })}
    </tr>
  );
}

function TableBodyRow<TRow>({
  row,
  rowIndex,
  columns,
  rowDataAttrs,
  onRowClick,
}: {
  readonly row: TRow;
  readonly rowIndex: number;
  readonly columns: readonly IDataTableColumn<TRow>[];
  readonly rowDataAttrs?: (row: TRow, index: number) => Record<string, string | undefined>;
  readonly onRowClick?: (row: TRow, index: number) => void;
}): ReactElement {
  return (
    <tr className={onRowClick ? 'dui-table__row--clickable' : undefined}
        onClick={onRowClick ? () => onRowClick(row, rowIndex) : undefined}
        {...(rowDataAttrs ? rowDataAttrs(row, rowIndex) : undefined)}>
      {columns.map((col) => {
        const cellAlign = alignClass(col as IDataTableColumn<unknown>);
        if (col.rowHeader) {
          return (
            <th key={col.key}
                scope="row"
                className={cellAlign}>
              {col.cell(row, rowIndex)}
            </th>
          );
        }
        return (
          <td key={col.key}
              className={cellAlign}>
            {col.cell(row, rowIndex)}
          </td>
        );
      })}
    </tr>
  );
}

/** Accessible lightweight table with optional column sorting, tabular numerals, and empty state. */
export function DataTable<TRow>({
  columns,
  rows,
  rowKey,
  rowDataAttrs,
  sort: controlledSort,
  defaultSort = null,
  onSortChange,
  empty = 'No items',
  caption,
  compact = false,
  onRowClick,
  className,
  testId,
}: IDataTableProps<TRow>): ReactElement {
  const [internalSort, setInternalSort] = useState<IDataTableSort | null>(defaultSort);
  const activeSort = controlledSort !== undefined ? controlledSort : internalSort;

  const toggleSort = (columnKey: string): void => {
    const next = DataTableModel.nextSort(activeSort, columnKey);
    if (controlledSort === undefined) setInternalSort(next);
    onSortChange?.(next);
  };

  const sortedRows = useMemo(() => {
    if (!activeSort) return rows;
    const col = columns.find((candidate) => candidate.key === activeSort.key);
    return DataTableModel.sortRows(rows, activeSort, col?.sortValue);
  }, [rows, columns, activeSort]);

  if (rows.length === 0) {
    return (
      <div className={ClassNames.join('dui-table__empty', className)}
           data-test-id={testId ? `${testId}-empty` : undefined}>
        {empty}
      </div>
    );
  }

  return (
    <div className={ClassNames.join('dui-table-wrap', className)}>
      <table className={ClassNames.join('dui-table', compact && 'dui-table--compact')}
             data-test-id={testId}>
        {caption ? <caption className="dui-table__caption">{caption}</caption> : null}
        <thead>
          <TableHeadRow columns={columns}
                        activeSort={activeSort}
                        testId={testId}
                        onToggleSort={toggleSort} />
        </thead>
        <tbody>
          {sortedRows.map((row, rowIndex) => (
            <TableBodyRow key={rowKey(row, rowIndex)}
                          row={row}
                          rowIndex={rowIndex}
                          columns={columns}
                          rowDataAttrs={rowDataAttrs}
                          onRowClick={onRowClick} />
          ))}
        </tbody>
      </table>
    </div>
  );
}
