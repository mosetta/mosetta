import { AppError } from '@mosetta/core';
import { describe, expect, it } from 'vitest';
import {
  createDevSecrets,
  DEFAULT_INTERSECTION_LIMITS,
  DevContentFailure,
  DevIsolateError,
  DevProjectMemoryFailure,
  DevRuntimeError,
  DevSecretsError,
  DevServerConfigError,
  DevSqlError,
  formatLimitDiagnostic,
  IntersectionLimitError,
  isAllowedBuiltinImport,
  isBlockedInternalUrl,
  isDisallowedExternalImport,
  isIntersectionLimitCode,
  NodeProjectDatabase,
  openNodeSqlStorage,
  parseLimitErrorMessage,
  resolveIntersectionLimits,
  splitSqlStatements,
} from '../src/dev-runtime';
import type { TIntersectionLimitCode } from '../src/dev-runtime';
import { devContentFailure } from '../src/devContent';

describe('DevRuntimeError hierarchy', () => {
  it('derives all domain errors from DevRuntimeError and AppError', () => {
    const limitErr = new IntersectionLimitError('CPU_LIMIT_EXCEEDED', 'cpu exceeded', { cpuMs: 72 });
    const wallErr = new IntersectionLimitError('WALL_TIMEOUT', 'timed out');
    const contentErr = new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
    const memoryErr = new DevProjectMemoryFailure(409, 'CONFLICT');
    const secretsErr = new DevSecretsError('INVALID_SECRET_NAME', 'bad secret name');
    const sqlErr = new DevSqlError('SQL_NO_ROWS', 'no rows');
    const isolateErr = new DevIsolateError('ISOLATE_WORKER_ERROR', 'boom', { name: 'CustomError' });
    const configErr = new DevServerConfigError('INVALID_CONTENT_PROFILE', 'bad profile');

    for (const err of [limitErr, wallErr, contentErr, memoryErr, secretsErr, sqlErr, isolateErr, configErr]) {
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(AppError);
      expect(err).toBeInstanceOf(DevRuntimeError);
      expect(AppError.isAnyAppError(err)).toBe(true);
    }

    expect(limitErr.status).toBe(500);
    expect(limitErr.code).toBe('CPU_LIMIT_EXCEEDED');
    expect(limitErr.details).toEqual({ cpuMs: 72 });
    expect(limitErr.name).toBe('IntersectionLimitError');
    expect(AppError.isAppError(limitErr, 'DEV_RUNTIME_LIMIT_CPU_LIMIT_EXCEEDED')).toBe(true);

    expect(wallErr.status).toBe(504);
    expect(wallErr.code).toBe('WALL_TIMEOUT');

    expect(contentErr.status).toBe(403);
    expect(contentErr.code).toBe('LOCAL_WRITE_PRINCIPAL_REQUIRED');
    expect(contentErr.message).toBe('LOCAL_WRITE_PRINCIPAL_REQUIRED');

    expect(memoryErr.status).toBe(409);
    expect(memoryErr.code).toBe('CONFLICT');
    expect(memoryErr.message).toBe('CONFLICT');

    expect(secretsErr.status).toBe(400);
    expect(sqlErr.status).toBe(500);
    expect(isolateErr.name).toBe('CustomError');
    expect(configErr.code).toBe('INVALID_CONTENT_PROFILE');
  });

  it('maps DevContentFailure, IntersectionLimitError, and unknown errors in devContentFailure()', async () => {
    const contentRes = devContentFailure(new DevContentFailure(403, 'LOCAL_CALLBACK_REFUSED'));
    expect(contentRes.status).toBe(403);
    expect(await contentRes.json()).toEqual({ error: { code: 'LOCAL_CALLBACK_REFUSED' } });

    const limitRes = devContentFailure(new IntersectionLimitError('WALL_TIMEOUT', 'exceeded wall limit'));
    expect(limitRes.status).toBe(504);
    expect(limitRes.headers.get('x-mosetta-limit-code')).toBe('WALL_TIMEOUT');
    expect(await limitRes.text()).toContain('WALL_TIMEOUT');

    const fallbackRes = devContentFailure(new Error('unexpected failure'));
    expect(fallbackRes.status).toBe(503);
    expect(await fallbackRes.json()).toEqual({ error: { code: 'LOCAL_CONTENT_UNAVAILABLE' } });
  });

  it('throws DevSecretsError for invalid secret names, read errors, and malformed JSON', async () => {
    const secrets = createDevSecrets({
      fetch: () => Promise.resolve(new Response('not-json', { status: 200 })),
    });
    await expect(secrets.get('lowercase_bad')).rejects.toBeInstanceOf(DevSecretsError);
    await expect(secrets.get('VALID_KEY')).rejects.toBeInstanceOf(DevSecretsError);

    const failingSecrets = createDevSecrets({
      fetch: () => Promise.resolve(new Response('nope', { status: 500 })),
    });
    await expect(failingSecrets.get('VALID_KEY')).rejects.toBeInstanceOf(DevSecretsError);
  });
});

describe('NodeSqlStorage and NodeProjectDatabase error & splitter behavior', () => {
  it('splits SQL scripts with quotes, comments, and triggers without breaking trigger bodies', () => {
    const script = `
      -- Leading comment
      CREATE TABLE log (id INTEGER PRIMARY KEY, msg TEXT);
      /* Block comment ; with semicolon */
      CREATE TEMP TRIGGER trg_log AFTER INSERT ON log BEGIN
        UPDATE log SET msg = CASE WHEN NEW.msg = ';' THEN 'semi' ELSE NEW.msg END WHERE id = NEW.id;
      END;
      INSERT INTO log (msg) VALUES ('hello; ''world''');
    `;
    const parts = splitSqlStatements(script);
    expect(parts).toHaveLength(3);
    expect(parts[0]).toContain('CREATE TABLE log');
    expect(parts[1]).toContain('CREATE TEMP TRIGGER trg_log');
    expect(parts[1]).toContain('END');
    expect(parts[2]).toContain('VALUES (\'hello; \'\'world\'\'\')');
  });

  it('throws DevSqlError for empty one(), invalid parameter types, and legacy tables under businessOnly', async () => {
    const storage = openNodeSqlStorage(':memory:');
    try {
      storage.sql.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
      expect(() => storage.sql.exec('SELECT * FROM items').one()).toThrow(DevSqlError);
      expect(() => storage.sql.exec('INSERT INTO items (name) VALUES (?)', { bad: true })).toThrow(DevSqlError);

      // Nested savepoint rollback leaves outer transaction intact.
      const runInnerAbort = (): void => {
        storage.transaction(() => {
          storage.sql.exec('INSERT INTO items (name) VALUES (?)', 'inner');
          throw new DevSqlError('SQL_EXECUTION_FAILED', 'abort inner');
        });
      };
      storage.transaction(() => {
        storage.sql.exec('INSERT INTO items (name) VALUES (?)', 'outer');
        expect(runInnerAbort).toThrow(DevSqlError);
      });
      expect(storage.sql.exec<{ name: string }>('SELECT name FROM items').toArray()).toEqual([{ name: 'outer' }]);
    } finally {
      storage.close();
    }

    const db = new NodeProjectDatabase(':memory:', { businessOnly: true });
    try {
      await db.query('CREATE TABLE editor_resources (id INTEGER PRIMARY KEY)', []);
      await expect(db.query('SELECT 1', [])).rejects.toBeInstanceOf(DevSqlError);
    } finally {
      db.close();
    }
  });
});

describe('CF ∩ VPS intersection limits helpers', () => {
  it('resolves, clamps, and deduplicates limits and allowedFetchOrigins', () => {
    const resolved = resolveIntersectionLimits({
      maxMemoryMb: 4,
      maxCpuMs: 0,
      maxWallMs: 1,
      maxSubrequests: -5,
      allowedFetchOrigins: [
        'http://127.0.0.1:4321/path',
        'http://127.0.0.1:4321/other',
        'not a url',
      ],
    });
    expect(resolved.maxMemoryMb).toBe(16);
    expect(resolved.maxCpuMs).toBe(1);
    expect(resolved.maxWallMs).toBe(10);
    expect(resolved.maxSubrequests).toBe(0);
    expect(resolved.allowedFetchOrigins).toEqual(['http://127.0.0.1:4321']);
  });

  it('honors MOSETTA_DEV_MAX_CPU_MS when overrides.maxCpuMs is omitted and keeps explicit overrides authoritative', () => {
    const prev = process.env.MOSETTA_DEV_MAX_CPU_MS;
    try {
      process.env.MOSETTA_DEV_MAX_CPU_MS = '250';
      expect(resolveIntersectionLimits().maxCpuMs).toBe(250);
      expect(resolveIntersectionLimits({ maxCpuMs: 50 }).maxCpuMs).toBe(50);
      process.env.MOSETTA_DEV_MAX_CPU_MS = 'not-a-number';
      expect(resolveIntersectionLimits().maxCpuMs).toBe(DEFAULT_INTERSECTION_LIMITS.maxCpuMs);
    } finally {
      if (prev === undefined) delete process.env.MOSETTA_DEV_MAX_CPU_MS;
      else process.env.MOSETTA_DEV_MAX_CPU_MS = prev;
    }
  });

  it('validates limit codes, formats diagnostics, and parses tagged limit messages', () => {
    const allCodes: readonly TIntersectionLimitCode[] = [
      'DISALLOWED_IMPORT',
      'DISALLOWED_PROCESS_ENV',
      'DISALLOWED_RUNTIME_WASM',
      'CPU_LIMIT_EXCEEDED',
      'WALL_TIMEOUT',
      'SUBREQUEST_LIMIT_EXCEEDED',
      'MEMORY_LIMIT_EXCEEDED',
      'BLOCKED_INTERNAL_FETCH',
    ];
    for (const code of allCodes) {
      expect(isIntersectionLimitCode(code)).toBe(true);
      const err = new IntersectionLimitError(code, `msg for ${code}`);
      const diag = formatLimitDiagnostic(err, 'worker-a');
      expect(diag).toContain(code);
      expect(diag).toContain('(worker-a)');
      expect(diag).toContain('How to fix:');
      expect(parseLimitErrorMessage(`[MOSETTA_LIMIT:${code}] detail text`)).toEqual({
        code,
        message: 'detail text',
      });
    }
    expect(isIntersectionLimitCode('UNKNOWN_CODE')).toBe(false);
    expect(parseLimitErrorMessage('plain error message')).toBeNull();
  });

  it('classifies imports and SSRF-blocked internal URLs accurately', () => {
    const allowedBuiltins = new Set(DEFAULT_INTERSECTION_LIMITS.allowedNodeBuiltins);
    expect(isAllowedBuiltinImport('node:crypto', allowedBuiltins)).toBe(true);
    expect(isAllowedBuiltinImport('node:fs', allowedBuiltins)).toBe(false);
    expect(isDisallowedExternalImport('./local.js', allowedBuiltins)).toBe(false);
    expect(isDisallowedExternalImport('cloudflare:workers', allowedBuiltins)).toBe(true);
    expect(isDisallowedExternalImport('node:child_process', allowedBuiltins)).toBe(true);
    expect(isDisallowedExternalImport('fs', allowedBuiltins)).toBe(true);

    const allowedOrigins = new Set(['http://127.0.0.1:8787']);
    expect(isBlockedInternalUrl('http://127.0.0.1:8787/api', allowedOrigins)).toBe(false);
    expect(isBlockedInternalUrl('http://127.0.0.1:9999/api', allowedOrigins)).toBe(true);
    expect(isBlockedInternalUrl('http://169.254.169.254/latest/meta-data')).toBe(true);
    expect(isBlockedInternalUrl('http://[::1]/')).toBe(true);
    expect(isBlockedInternalUrl('http://[::ffff:127.0.0.1]/')).toBe(true);
    expect(isBlockedInternalUrl('http://service.internal/')).toBe(true);
    expect(isBlockedInternalUrl('ftp://example.com/file')).toBe(true);
    expect(isBlockedInternalUrl('https://api.example.com/v1')).toBe(false);
  });
});
