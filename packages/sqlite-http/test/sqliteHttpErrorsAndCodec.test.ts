import { afterEach, describe, expect, it } from 'vitest';
import { AppError, Errors, UnexpectedVariantError } from '@mosetta/core';
import {
  HranaError,
  HranaNamespacePool,
  HranaPipelineClient,
  HranaSqlDatabase,
  HranaValueCodec,
  SqlMigrationRunner,
  SqliteHttpError,
  SqliteMigrationError,
  SqliteValidationError,
} from '../src/index';
import type { IHranaStmtResult, THranaValue } from '../src/index';
import { NodeSqliteDatabase, NodeSqliteProjectPool } from '../src/nodeSqlite';

describe('@mosetta/sqlite-http errors, codec, and migration edge cases', () => {
  const openDbs: NodeSqliteDatabase[] = [];

  afterEach(() => {
    for (const db of openDbs.splice(0)) db.close();
  });

  describe('SqliteHttpError hierarchy (AppError integration)', () => {
    it('recognizes HranaError, SqliteValidationError, and SqliteMigrationError via AppError guards and preserves causal chains', () => {
      const rootCause = new Error('socket hang up');
      const hranaErr = new HranaError('upstream unavailable', {
        status: 503,
        code: 'SQLITE_BUSY',
        parentError: rootCause,
      });

      expect(hranaErr).toBeInstanceOf(SqliteHttpError);
      expect(hranaErr).toBeInstanceOf(AppError);
      expect(AppError.isAnyAppError(hranaErr)).toBe(true);
      expect(AppError.isAppError<HranaError>(hranaErr, 'HRANA_ERROR')).toBe(true);
      expect(hranaErr.name).toBe('HranaError');
      expect(hranaErr.status).toBe(503);
      expect(hranaErr.code).toBe('SQLITE_BUSY');
      expect(hranaErr.retryable).toBe(true);
      expect(hranaErr.parentError).toBe(rootCause);
      expect(Errors.chain(hranaErr)).toEqual([hranaErr, rootCause]);

      const rateLimited = new HranaError('rate limited', { status: 429 });
      expect(rateLimited.retryable).toBe(true);

      const unauthorized = new HranaError('unauthorized', { status: 401 });
      expect(unauthorized.retryable).toBe(false);

      const busyCode = new HranaError('database locked', { code: 'SQLITE_LOCKED' });
      expect(busyCode.retryable).toBe(true);

      const syntaxCode = new HranaError('syntax error', { code: 'SQL_ERROR' });
      expect(syntaxCode.retryable).toBe(false);

      const validationErr = new SqliteValidationError('bad param', { field: 'params' });
      expect(validationErr).toBeInstanceOf(SqliteHttpError);
      expect(AppError.isAppError<SqliteValidationError>(validationErr, 'SQLITE_VALIDATION_ERROR')).toBe(true);
      expect(validationErr.status).toBe(400);
      expect(validationErr.retryable).toBe(false);
      expect(validationErr.field).toBe('params');

      const migrationErr = new SqliteMigrationError('step failed', {
        migrationName: '003_broken',
        parentError: hranaErr,
      });
      expect(migrationErr).toBeInstanceOf(SqliteHttpError);
      expect(AppError.isAppError<SqliteMigrationError>(migrationErr, 'SQLITE_MIGRATION_ERROR')).toBe(true);
      expect(migrationErr.migrationName).toBe('003_broken');
      expect(Errors.chain(migrationErr)).toEqual([migrationErr, hranaErr, rootCause]);
    });
  });

  describe('HranaValueCodec edge cases', () => {
    it('round-trips empty blobs, multi-chunk blobs (>32KB), ArrayBuffer, and typed array views', () => {
      const empty = new Uint8Array(0);
      expect(HranaValueCodec.decode(HranaValueCodec.encode(empty))).toEqual(empty);

      // Multi-chunk blob exceeding 0x8000 (32768 bytes)
      const large = new Uint8Array(40_000);
      for (let i = 0; i < large.length; i += 1) {
        large[i] = i & 0xff;
      }
      const encodedLarge = HranaValueCodec.encode(large);
      expect(encodedLarge.type).toBe('blob');
      expect(HranaValueCodec.decode(encodedLarge)).toEqual(large);

      // ArrayBuffer and DataView / sub-slice view
      const rawBuf = new Uint8Array([1, 2, 3, 4, 5, 6]).buffer;
      expect(HranaValueCodec.decode(HranaValueCodec.encode(rawBuf))).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6]));

      const subView = new DataView(rawBuf, 2, 3);
      expect(HranaValueCodec.decode(HranaValueCodec.encode(subView))).toEqual(new Uint8Array([3, 4, 5]));
    });

    it('handles integer boundaries, floats, nulls, and rejects non-finite or unsupported values with SqliteValidationError', () => {
      expect(HranaValueCodec.encode(null)).toEqual({ type: 'null' });
      expect(HranaValueCodec.encode(undefined)).toEqual({ type: 'null' });
      expect(HranaValueCodec.encode(0)).toEqual({ type: 'integer', value: '0' });
      expect(HranaValueCodec.encode(Number.MIN_SAFE_INTEGER)).toEqual({
        type: 'integer',
        value: String(Number.MIN_SAFE_INTEGER),
      });
      // Beyond MAX_SAFE_INTEGER falls back to float
      expect(HranaValueCodec.encode(Number.MAX_SAFE_INTEGER + 2)).toEqual({
        type: 'float',
        value: Number.MAX_SAFE_INTEGER + 2,
      });
      expect(HranaValueCodec.encode(-0.125)).toEqual({ type: 'float', value: -0.125 });

      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, { a: 1 }, Symbol('x')]) {
        try {
          HranaValueCodec.encode(bad);
          expect.unreachable('expected SqliteValidationError');
        } catch (error) {
          expect(AppError.isAppError<SqliteValidationError>(error, 'SQLITE_VALIDATION_ERROR')).toBe(true);
        }
      }
    });

    it('rejects malformed wire values, invalid base64, unknown variants, and malformed statement results', () => {
      expect(() => HranaValueCodec.decode(null as unknown as THranaValue)).toThrow(HranaError);
      expect(() => HranaValueCodec.decode({ type: 'integer', value: '' })).toThrow(HranaError);
      expect(() => HranaValueCodec.decode({ type: 'integer', value: 'not-a-number' })).toThrow(HranaError);
      expect(() => HranaValueCodec.decode({ type: 'float', value: Number.NaN })).toThrow(HranaError);
      expect(() => HranaValueCodec.decode({ type: 'text', value: 123 as unknown as string })).toThrow(HranaError);

      try {
        HranaValueCodec.decode({ type: 'blob', base64: '!!!invalid-base64!!!' });
        expect.unreachable('expected invalid base64 to throw HranaError');
      } catch (error) {
        expect(AppError.isAppError<HranaError>(error, 'HRANA_ERROR')).toBe(true);
        expect((error as HranaError).parentError).toBeInstanceOf(Error);
      }

      expect(() => HranaValueCodec.decode({ type: 'future_type' } as unknown as THranaValue)).toThrow(
        UnexpectedVariantError,
      );

      expect(() => HranaValueCodec.toDatabaseQuery({} as unknown as IHranaStmtResult)).toThrow(HranaError);
    });
  });

  describe('HranaPipelineClient & HranaNamespacePool error handling', () => {
    it('wraps network failures as retryable HranaError with parentError and rejects malformed pipeline payloads', async () => {
      const networkCause = new Error('ECONNREFUSED');
      const failingClient = new HranaPipelineClient({
        url: 'http://sqld.internal:8080',
        fetchImpl: () => Promise.reject(networkCause),
      });

      try {
        await failingClient.executeOne('SELECT 1', []);
        expect.unreachable('expected network failure');
      } catch (error) {
        expect(AppError.isAppError<HranaError>(error, 'HRANA_ERROR')).toBe(true);
        expect((error as HranaError).retryable).toBe(true);
        expect((error as HranaError).parentError).toBe(networkCause);
      }

      const invalidJsonClient = new HranaPipelineClient({
        url: 'http://sqld.internal:8080',
        fetchImpl: () => Promise.resolve(new Response('not-json', { status: 200 })),
      });
      await expect(invalidJsonClient.executeOne('SELECT 1', [])).rejects.toThrow(HranaError);

      const missingResultsClient = new HranaPipelineClient({
        url: 'http://sqld.internal:8080',
        fetchImpl: () => Promise.resolve(Response.json({ baton: null }, { status: 200 })),
      });
      await expect(missingResultsClient.executeOne('SELECT 1', [])).rejects.toThrow(HranaError);

      const serverErrorClient = new HranaPipelineClient({
        url: 'http://sqld.internal:8080',
        fetchImpl: () => Promise.resolve(new Response('service unavailable', { status: 503 })),
      });
      await expect(serverErrorClient.executeOne('SELECT 1', [])).rejects.toMatchObject({
        name: 'HranaError',
        status: 503,
        retryable: true,
      });
    });

    it('rejects invalid HranaNamespacePool configuration, cross-database batch statements, and NodeSqliteProjectPool invalid ids', async () => {
      expect(() => new HranaNamespacePool({})).toThrow(SqliteValidationError);

      const pool = new HranaNamespacePool({ baseUrl: 'http://sqld.internal:8080' });
      expect(() => pool.namespaceFor('---')).toThrow(SqliteValidationError);
      await expect(pool.provision('proj-1')).rejects.toThrow(SqliteValidationError);

      const db1 = new HranaSqlDatabase({ url: 'http://sqld.internal:8080' });
      const db2 = new HranaSqlDatabase({ url: 'http://sqld.internal:8080' });
      await expect(db1.batch([db2.prepare('SELECT 1')])).rejects.toThrow(SqliteValidationError);

      const nodeDb1 = new NodeSqliteDatabase(':memory:');
      const nodeDb2 = new NodeSqliteDatabase(':memory:');
      openDbs.push(nodeDb1, nodeDb2);
      await expect(nodeDb1.batch([nodeDb2.prepare('SELECT 1')])).rejects.toThrow(SqliteValidationError);
      expect(() => nodeDb1.prepare('SELECT ?').bind({ bad: true })).toThrow(SqliteValidationError);

      const nodePool = new NodeSqliteProjectPool({ directory: '/tmp/unused' });
      expect(() => nodePool.pathFor('...')).toThrow(SqliteValidationError);
    });
  });

  describe('SqlMigrationRunner error cases', () => {
    it('rejects unsafe ledger table names with SqliteMigrationError', async () => {
      const db = new NodeSqliteDatabase(':memory:');
      openDbs.push(db);

      expect(() => new SqlMigrationRunner({ tableName: 'bad; DROP TABLE users;--' })).toThrow(SqliteMigrationError);
      await expect(
        SqlMigrationRunner.apply(db, [], { tableName: '123_starts_with_digit' }),
      ).rejects.toThrow(SqliteMigrationError);
    });

    it('rejects empty migration names and wraps failing migration SQL with parentError and atomic rollback', async () => {
      const db = new NodeSqliteDatabase(':memory:');
      openDbs.push(db);

      await expect(
        SqlMigrationRunner.apply(db, [{ name: '   ', sql: 'SELECT 1;' }]),
      ).rejects.toThrow(SqliteMigrationError);

      try {
        await SqlMigrationRunner.apply(db, [
          { name: '001_ok', sql: 'CREATE TABLE t_ok (id TEXT PRIMARY KEY);' },
          {
            name: '002_fails',
            sql: `
              CREATE TABLE t_rolled_back (id TEXT PRIMARY KEY);
              THIS IS INVALID SQL SYNTAX;
            `,
          },
        ]);
        expect.unreachable('expected migration 002_fails to throw SqliteMigrationError');
      } catch (error) {
        expect(AppError.isAppError<SqliteMigrationError>(error, 'SQLITE_MIGRATION_ERROR')).toBe(true);
        const migrationError = error as SqliteMigrationError;
        expect(migrationError.migrationName).toBe('002_fails');
        expect(migrationError.parentError).toBeInstanceOf(Error);
        expect(Errors.chain(migrationError).length).toBeGreaterThanOrEqual(2);
      }

      // 001_ok succeeded, 002_fails rolled back completely (neither table nor ledger row exists)
      const tables = await db.prepare(
        'SELECT name FROM sqlite_master WHERE type = \'table\' ORDER BY name',
      ).all<{ name: string }>();
      expect(tables.results.map((r) => r.name)).toContain('t_ok');
      expect(tables.results.map((r) => r.name)).not.toContain('t_rolled_back');

      const ledger = await db.prepare('SELECT name FROM _mosetta_migrations').all<{ name: string }>();
      expect(ledger.results).toEqual([{ name: '001_ok' }]);
    });
  });
});
