import { describe, expect, it } from 'vitest';
import {
  buildDeleteRowSql,
  buildInsertRowSql,
  buildLimitedReadOnlyQuerySql,
  buildSelectRowsSql,
  buildUpdateCellSql,
  DATABASE_MIGRATIONS_TABLE,
  DATABASE_ROWID_ALIAS,
  DATABASE_ROWID_COLUMN,
  isReadOnlyTable,
  isSystemSqliteTable,
  parseTableColumns,
  quoteSqlIdentifier,
} from '../src/database/databaseSqlBuilder';
import {
  clampOffset,
  clampRowLimit,
  formatSqliteError,
  scalarToText,
  serializeCellValue,
} from '../src/database/databaseValues';
import { MAX_READ_ONLY_SQL_LENGTH, tokenizeSql, validateReadOnlySql } from '../src/database/databaseSqlLexer';

describe('databaseSqlLexer — tokenizeSql and validateReadOnlySql', () => {
  it('accepts valid read-only SELECT, WITH ... SELECT, EXPLAIN, and inspection PRAGMA statements', () => {
    const allowed: readonly [string, 'select' | 'with' | 'explain' | 'pragma', boolean][] = [
      ['SELECT * FROM orders', 'select', true],
      ['  select id, name from "orders" where status = \'open\';  ', 'select', true],
      ['SELECT \'a; DROP TABLE orders;\' AS literal, "delete", `update`, [insert] FROM items', 'select', true],
      ['SELECT X\'deadbeef\', x\'00ff\', CASE WHEN x = 1 THEN \'a\' ELSE \'b\' END FROM t', 'select', true],
      ['/* leading comment */ SELECT * FROM users -- trailing comment', 'select', true],
      ['-- line comment\nWITH recent AS (SELECT id FROM orders WHERE total > 10) SELECT * FROM recent', 'with', true],
      ['SELECT \'escaped \'\'quote\'\'\' AS s, "col""quote" FROM `tbl``q`', 'select', true],
      ['EXPLAIN SELECT * FROM orders', 'explain', false],
      ['EXPLAIN QUERY PLAN SELECT * FROM orders', 'explain', false],
      ['EXPLAIN QUERY PLAN WITH c AS (SELECT 1) SELECT * FROM c', 'explain', false],
      ['PRAGMA table_info(orders)', 'pragma', false],
      ['PRAGMA table_info(\'orders\')', 'pragma', false],
      ['PRAGMA table_xinfo("orders")', 'pragma', false],
      ['PRAGMA index_list(orders)', 'pragma', false],
      ['PRAGMA index_info(\'idx_orders\')', 'pragma', false],
      ['PRAGMA foreign_key_list(orders)', 'pragma', false],
      ['PRAGMA table_list', 'pragma', false],
      ['PRAGMA table_list(orders);', 'pragma', false],
    ];
    for (const [sql, kind, wrappable] of allowed) {
      const result = validateReadOnlySql(sql);
      expect(result, sql).toMatchObject({ ok: true, kind, wrappable });
    }
  });

  it('blocks every mutating, DDL, transaction, multi-statement, comment-obfuscated, and PRAGMA bypass attempt', () => {
    const blocked: readonly [string, string][] = [
      ['', 'EMPTY_QUERY'],
      ['   -- only a comment\n/* block */  ', 'EMPTY_QUERY'],
      [';', 'EMPTY_QUERY'],
      ['a'.repeat(MAX_READ_ONLY_SQL_LENGTH + 1), 'QUERY_TOO_LARGE'],
      ['SELECT 1\0', 'INVALID_SQL'],
      ['SELECT \'unterminated', 'INVALID_SQL'],
      ['SELECT X\'abcd', 'INVALID_SQL'],
      ['SELECT "unterminated FROM t', 'INVALID_SQL'],
      ['SELECT `unterminated FROM t', 'INVALID_SQL'],
      ['SELECT [unterminated FROM t', 'INVALID_SQL'],
      ['SELECT /* unterminated comment 1', 'INVALID_SQL'],
      ['SELECT 1; SELECT 2', 'MULTI_STATEMENT_NOT_ALLOWED'],
      ['SELECT 1; DROP TABLE users', 'MULTI_STATEMENT_NOT_ALLOWED'],
      ['SELECT 1;;', 'MULTI_STATEMENT_NOT_ALLOWED'],
      ['INSERT INTO users VALUES (1)', 'READ_ONLY_VIOLATION'],
      ['UPDATE users SET name = \'x\'', 'READ_ONLY_VIOLATION'],
      ['DELETE FROM users', 'READ_ONLY_VIOLATION'],
      ['REPLACE INTO users VALUES (1)', 'READ_ONLY_VIOLATION'],
      ['DROP TABLE users', 'READ_ONLY_VIOLATION'],
      ['ALTER TABLE users ADD COLUMN x TEXT', 'READ_ONLY_VIOLATION'],
      ['CREATE TABLE evil (id INT)', 'READ_ONLY_VIOLATION'],
      ['ATTACH DATABASE \':memory:\' AS aux', 'READ_ONLY_VIOLATION'],
      ['DETACH DATABASE aux', 'READ_ONLY_VIOLATION'],
      ['VACUUM', 'READ_ONLY_VIOLATION'],
      ['REINDEX', 'READ_ONLY_VIOLATION'],
      ['ANALYZE', 'READ_ONLY_VIOLATION'],
      ['BEGIN TRANSACTION', 'READ_ONLY_VIOLATION'],
      ['COMMIT', 'READ_ONLY_VIOLATION'],
      ['ROLLBACK', 'READ_ONLY_VIOLATION'],
      ['/* comment */ DELETE FROM users', 'READ_ONLY_VIOLATION'],
      ['-- comment\nINSERT INTO users VALUES (1)', 'READ_ONLY_VIOLATION'],
      ['WITH cte AS (SELECT 1) DELETE FROM users', 'READ_ONLY_VIOLATION'],
      ['WITH cte AS (SELECT 1) INSERT INTO users SELECT * FROM cte', 'READ_ONLY_VIOLATION'],
      ['WITH cte AS (SELECT 1) UPDATE users SET a = 1', 'READ_ONLY_VIOLATION'],
      ['WITH cte AS (VALUES (1)) VALUES (1)', 'READ_ONLY_VIOLATION'],
      ['SELECT load_extension(\'/tmp/evil.so\')', 'READ_ONLY_VIOLATION'],
      ['SELECT 1 UNION PRAGMA table_list', 'READ_ONLY_VIOLATION'],
      ['EXPLAIN DELETE FROM users', 'READ_ONLY_VIOLATION'],
      ['EXPLAIN PRAGMA table_list', 'READ_ONLY_VIOLATION'],
      ['EXPLAIN', 'READ_ONLY_VIOLATION'],
      ['PRAGMA writable_schema = ON', 'READ_ONLY_VIOLATION'],
      ['PRAGMA journal_mode = WAL', 'READ_ONLY_VIOLATION'],
      ['PRAGMA foreign_keys = OFF', 'READ_ONLY_VIOLATION'],
      ['PRAGMA table_info = users', 'READ_ONLY_VIOLATION'],
      ['PRAGMA main.table_info(users)', 'READ_ONLY_VIOLATION'],
      ['PRAGMA table_info', 'INVALID_SQL'],
      ['PRAGMA table_info(a, b)', 'INVALID_SQL'],
      ['PRAGMA', 'READ_ONLY_VIOLATION'],
      ['12345', 'READ_ONLY_VIOLATION'],
    ];
    for (const [sql, code] of blocked) {
      const result = validateReadOnlySql(sql);
      expect(result, sql).toMatchObject({ ok: false, code });
    }
  });

  it('tokenizes operators, comments at EOF, identifiers with $ and digits, and escaped quotes cleanly', () => {
    const lexed = tokenizeSql('SELECT col$1, _A2 + 2 = 3 -- eof comment');
    expect(lexed.ok).toBe(true);
    if (lexed.ok) {
      expect(lexed.tokens.map((t) => t.kind)).toEqual(['word', 'word', 'punct', 'word', 'other', 'other', 'equals', 'other']);
    }
  });
});

describe('databaseSqlBuilder — identifiers, schema parsing, DML builders, and codecs', () => {
  const userSchema = parseTableColumns({
    columns: ['cid', 'name', 'type', 'notnull', 'dflt_value', 'pk'],
    rows: [
      [0, 'id', 'INTEGER', 1, null, 1],
      [1, 'email', 'TEXT', 1, '\'anon\'', 0],
      [2, 'bio', 'TEXT', 0, null, 0],
    ],
    changes: 0,
    lastRowId: 0,
    rowsRead: 3,
    rowsWritten: 0,
  });

  const compositeSchema = parseTableColumns({
    columns: ['cid', 'name', 'type', 'notnull', 'dflt_value', 'pk'],
    rows: [
      [0, 'tenant_id', 'TEXT', 1, null, 2],
      [1, 'slug', 'TEXT', 1, null, 1],
      [2, 'title', 'TEXT', 0, null, 0],
    ],
    changes: 0,
    lastRowId: 0,
    rowsRead: 3,
    rowsWritten: 0,
  });

  const rowidSchema = parseTableColumns({
    columns: ['cid', 'name', 'type', 'notnull', 'dflt_value', 'pk'],
    rows: [[0, 'note', 'TEXT', 0, null, 0]],
    changes: 0,
    lastRowId: 0,
    rowsRead: 1,
    rowsWritten: 0,
  });

  const uneditableSchema = parseTableColumns({
    columns: ['cid', 'name', 'type', 'notnull', 'dflt_value', 'pk'],
    rows: [[0, '_rowid_', 'TEXT', 0, null, 0]],
    changes: 0,
    lastRowId: 0,
    rowsRead: 1,
    rowsWritten: 0,
  });

  it('classifies system/read-only tables, quotes identifiers safely, and clamps pagination values', () => {
    expect(isSystemSqliteTable('sqlite_schema')).toBe(true);
    expect(isSystemSqliteTable('SQLITE_SEQUENCE')).toBe(true);
    expect(isSystemSqliteTable('orders')).toBe(false);

    expect(isReadOnlyTable(DATABASE_MIGRATIONS_TABLE)).toBe(true);
    expect(isReadOnlyTable('_MOSETTA_MIGRATIONS')).toBe(true);
    expect(isReadOnlyTable('sqlite_master')).toBe(true);
    expect(isReadOnlyTable('orders')).toBe(false);

    expect(quoteSqlIdentifier('orders')).toBe('"orders"');
    expect(quoteSqlIdentifier('bad"name')).toBe('"bad""name"');
    expect(quoteSqlIdentifier('')).toBe('""');
    expect(quoteSqlIdentifier('a\0b')).toBe('""');

    expect(clampRowLimit(undefined, 50, 200)).toBe(50);
    expect(clampRowLimit('', 50, 200)).toBe(50);
    expect(clampRowLimit('0', 50, 200)).toBe(1);
    expect(clampRowLimit(999, 50, 200)).toBe(200);
    expect(clampRowLimit('25', 50, 200)).toBe(25);
    expect(clampOffset(-5)).toBe(0);
    expect(clampOffset('abc')).toBe(0);
    expect(clampOffset('40')).toBe(40);
    expect(clampOffset(12.9)).toBe(12);
  });

  it('parses PK ordering, fallback column positions, rowid fallback, and non-editable fallback', () => {
    expect(userSchema.pkMode).toBe('pk');
    expect(userSchema.pkColumns).toEqual(['id']);
    expect(userSchema.columns[1]).toMatchObject({ name: 'email', notNull: true, defaultValue: '\'anon\'' });
    expect(compositeSchema.pkColumns).toEqual(['slug', 'tenant_id']);
    expect(rowidSchema.pkMode).toBe('rowid');
    expect(rowidSchema.pkColumns).toEqual([DATABASE_ROWID_COLUMN]);
    expect(uneditableSchema.pkMode).toBe('none');
    expect(uneditableSchema.pkColumns).toEqual([]);

    const positional = parseTableColumns({
      columns: [],
      rows: [[undefined, 'col_a', 'TEXT', undefined, 42, undefined]],
      changes: 0,
      lastRowId: 0,
      rowsRead: 1,
      rowsWritten: 0,
    });
    expect(positional.columns[0]).toEqual({
      cid: 0,
      name: 'col_a',
      type: 'TEXT',
      notNull: false,
      defaultValue: '42',
      pk: 0,
    });
  });

  it('builds safe SELECT queries with sort validation, LIKE escaping, balanced OR, and rowid projection', () => {
    const basic = buildSelectRowsSql({ table: 'users', schema: userSchema, limit: 50, offset: 0 });
    expect(basic.ok).toBe(true);
    if (basic.ok) {
      expect(basic.rowsSql).toBe('SELECT "id", "email", "bio" FROM "users" ORDER BY "id" ASC LIMIT ? OFFSET ?');
      expect(basic.rowsParams).toEqual([50, 0]);
    }

    const searched = buildSelectRowsSql({
      table: 'users',
      schema: userSchema,
      limit: 25,
      offset: 50,
      sortColumn: 'email',
      sortDir: 'desc',
      search: '100%_\\test',
    });
    expect(searched.ok).toBe(true);
    if (searched.ok) {
      expect(searched.sort).toEqual({ column: 'email', direction: 'desc' });
      expect(searched.countParams).toEqual(['%100\\%\\_\\\\test%', '%100\\%\\_\\\\test%', '%100\\%\\_\\\\test%']);
      expect(searched.rowsSql).toContain('ORDER BY "email" DESC LIMIT ? OFFSET ?');
    }

    const rowidSelect = buildSelectRowsSql({ table: 'notes', schema: rowidSchema, limit: 10, offset: 0 });
    expect(rowidSelect.ok).toBe(true);
    if (rowidSelect.ok) {
      expect(rowidSelect.rowsSql).toContain(`"${DATABASE_ROWID_COLUMN}" AS "${DATABASE_ROWID_ALIAS}"`);
      expect(rowidSelect.rowsSql).toContain(`ORDER BY "${DATABASE_ROWID_COLUMN}" ASC`);
    }

    const emptyCols = buildSelectRowsSql({
      table: 'empty',
      schema: { columns: [], pkColumns: [], pkMode: 'none' },
      limit: 10,
      offset: 0,
    });
    expect(emptyCols.ok).toBe(true);
    if (emptyCols.ok) expect(emptyCols.rowsSql).toBe('SELECT 1 FROM "empty" LIMIT ? OFFSET ?');

    const badSort = buildSelectRowsSql({
      table: 'users',
      schema: userSchema,
      limit: 10,
      offset: 0,
      sortColumn: 'id; DROP TABLE users--',
    });
    expect(badSort).toMatchObject({ ok: false, code: 'INVALID_SORT_COLUMN' });
  });

  it('builds safe UPDATE, INSERT, and DELETE statements and rejects injections or read-only tables', () => {
    const upd = buildUpdateCellSql({
      table: 'users',
      schema: userSchema,
      pkValues: { id: 7 },
      column: 'bio',
      value: null,
    });
    expect(upd).toEqual({
      ok: true,
      sql: 'UPDATE "users" SET "bio" = ? WHERE "id" = ?',
      params: [null, 7],
    });

    const boolAndNullPk = buildUpdateCellSql({
      table: 'docs',
      schema: compositeSchema,
      pkValues: { slug: 'home', tenant_id: null },
      column: 'title',
      value: true,
    });
    expect(boolAndNullPk).toEqual({
      ok: true,
      sql: 'UPDATE "docs" SET "title" = ? WHERE "slug" = ? AND "tenant_id" IS NULL',
      params: [1, 'home'],
    });

    expect(buildUpdateCellSql({ table: '_mosetta_migrations', schema: userSchema, pkValues: { id: 1 }, column: 'bio', value: 'x' }))
      .toMatchObject({ ok: false, code: 'READ_ONLY_TABLE' });
    expect(buildUpdateCellSql({ table: 'users', schema: userSchema, pkValues: { id: 1 }, column: 'evil', value: 'x' }))
      .toMatchObject({ ok: false, code: 'UNKNOWN_COLUMN' });
    expect(buildUpdateCellSql({ table: 'users', schema: userSchema, pkValues: { id: 1 }, column: 'bio', value: Number.NaN }))
      .toMatchObject({ ok: false, code: 'INVALID_VALUE' });
    expect(buildUpdateCellSql({ table: 'users', schema: userSchema, pkValues: { id: 1 }, column: 'bio', value: { nested: 1 } }))
      .toMatchObject({ ok: false, code: 'INVALID_VALUE' });
    expect(buildUpdateCellSql({ table: 'users', schema: userSchema, pkValues: {}, column: 'bio', value: 'x' }))
      .toMatchObject({ ok: false, code: 'MISSING_PRIMARY_KEY' });
    expect(buildUpdateCellSql({ table: 'users', schema: userSchema, pkValues: { id: { bad: true } }, column: 'bio', value: 'x' }))
      .toMatchObject({ ok: false, code: 'INVALID_VALUE' });
    expect(buildUpdateCellSql({ table: 'raw', schema: uneditableSchema, pkValues: {}, column: '_rowid_', value: 'x' }))
      .toMatchObject({ ok: false, code: 'TABLE_NOT_EDITABLE' });

    expect(buildInsertRowSql({ table: 'users', schema: userSchema, values: { email: 'a@b.c', bio: false } })).toEqual({
      ok: true,
      sql: 'INSERT INTO "users" ("email", "bio") VALUES (?, ?)',
      params: ['a@b.c', 0],
    });
    expect(buildInsertRowSql({ table: 'users', schema: userSchema, values: {} })).toEqual({
      ok: true,
      sql: 'INSERT INTO "users" DEFAULT VALUES',
      params: [],
    });
    expect(buildInsertRowSql({ table: '_mosetta_migrations', schema: userSchema, values: {} }))
      .toMatchObject({ ok: false, code: 'READ_ONLY_TABLE' });
    expect(buildInsertRowSql({ table: 'users', schema: userSchema, values: { nope: 1 } }))
      .toMatchObject({ ok: false, code: 'UNKNOWN_COLUMN' });
    expect(buildInsertRowSql({ table: 'users', schema: userSchema, values: { email: undefined } }))
      .toMatchObject({ ok: false, code: 'INVALID_VALUE' });

    expect(buildDeleteRowSql({ table: 'users', schema: userSchema, pkValues: { id: 3 } })).toEqual({
      ok: true,
      sql: 'DELETE FROM "users" WHERE "id" = ?',
      params: [3],
    });
    expect(buildDeleteRowSql({ table: '_mosetta_migrations', schema: userSchema, pkValues: { id: 3 } }))
      .toMatchObject({ ok: false, code: 'READ_ONLY_TABLE' });
    expect(buildDeleteRowSql({ table: 'raw', schema: uneditableSchema, pkValues: {} }))
      .toMatchObject({ ok: false, code: 'TABLE_NOT_EDITABLE' });
  });

  it('wraps wrappable read-only queries with newline-safe LIMIT and leaves PRAGMA/EXPLAIN unwrapped', () => {
    const sel = validateReadOnlySql('SELECT 1 -- comment');
    expect(sel.ok).toBe(true);
    if (sel.ok) {
      const wrapped = buildLimitedReadOnlyQuerySql(sel, 100);
      expect(wrapped).toEqual({
        sql: 'SELECT * FROM (SELECT 1 -- comment\n) LIMIT ?',
        params: [101],
        wrapped: true,
      });
    }
    const pragma = validateReadOnlySql('PRAGMA table_list');
    expect(pragma.ok).toBe(true);
    if (pragma.ok) {
      expect(buildLimitedReadOnlyQuerySql(pragma, 100)).toEqual({
        sql: 'PRAGMA table_list',
        params: [],
        wrapped: false,
      });
    }
  });

  it('serializes cell values (null, primitives, BigInt, Uint8Array, ArrayBuffer, DataView) and maps SQLite errors', () => {
    expect(serializeCellValue(null)).toBeNull();
    expect(serializeCellValue(undefined)).toBeNull();
    expect(serializeCellValue('hello')).toBe('hello');
    expect(serializeCellValue(42)).toBe(42);
    expect(serializeCellValue(true)).toBe(true);
    expect(serializeCellValue(123n)).toBe(123);
    expect(serializeCellValue(9007199254740993n)).toBe('9007199254740993');
    expect(serializeCellValue(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))).toEqual({
      __mosettaType: 'blob',
      byteLength: 4,
      previewHex: 'deadbeef',
    });
    expect(serializeCellValue(new Uint8Array([1, 2]).buffer)).toEqual({
      __mosettaType: 'blob',
      byteLength: 2,
      previewHex: '0102',
    });
    expect(serializeCellValue(new DataView(new Uint8Array([0x0a, 0x0b]).buffer))).toEqual({
      __mosettaType: 'blob',
      byteLength: 2,
      previewHex: '0a0b',
    });
    expect(serializeCellValue({ custom: true })).toBe('{"custom":true}');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(scalarToText(circular)).toBe('');
    expect(scalarToText(null)).toBe('');
    expect(scalarToText(true)).toBe('true');
    expect(scalarToText(Symbol('x'))).toBe('');

    expect(formatSqliteError(new Error('UNIQUE constraint failed: users.email'))).toMatchObject({ status: 409, code: 'CONSTRAINT_UNIQUE' });
    expect(formatSqliteError(new Error('NOT NULL constraint failed: users.email'))).toMatchObject({ status: 400, code: 'CONSTRAINT_VIOLATION' });
    expect(formatSqliteError(new Error('FOREIGN KEY constraint failed'))).toMatchObject({ status: 400, code: 'CONSTRAINT_VIOLATION' });
    expect(formatSqliteError(new Error('no such table: missing'))).toMatchObject({ status: 400, code: 'SQL_ERROR' });
    expect(formatSqliteError(new Error('unexpected failure'))).toMatchObject({ status: 400, code: 'DATABASE_ERROR' });
    expect(formatSqliteError('')).toMatchObject({ status: 400, code: 'DATABASE_ERROR', message: 'Database query failed' });
  });
});
