import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import { createContentSchemas } from '@mosetta/content';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import { DatabaseCapability } from '../src/database';
import { isValidMutationInput, resourceTargetOf, validateContentDocument } from '../src/devContentMutations';
import { applyNotesUpdate, buildWebResourceBody } from '../src/devProjectMemoryPlan';
import type { IMemoryRow } from '../src/devProjectMemoryPlan';
import { DevSecrets, devSecretOf } from '../src/devSecrets';
import {
  constantTimeEqual,
  isHex64,
  isIconObjectKey,
  noStoreJson,
  quotedSha256,
  readBoundedStream,
  sha256Hex,
  utf8ByteLength,
} from '../src/devShared';
import { rawContentWrite, registryOf, requiredAccess, withCorsHeaders } from '../src/devWorkerAuth';
import { ctypeOf, diskEtagOf, keyFor } from '../src/devWorkerStorage';
import {
  devContentFailure,
  DevContentFailure,
  devMemoryFailure,
  DevProjectMemoryFailure,
  WorkerdDatabaseError,
  WorkerdError,
  WorkerdSecretError,
} from '../src/errors';

describe('WorkerdError hierarchy', () => {
  it('derives WorkerdError and subclasses from AppError with stable tags and exposure', () => {
    const cause = new Error('boom');
    const base = new WorkerdError({
      appErrorType: 'WORKERD_TEST',
      message: 'test failure',
      status: 502,
      exposure: 'internal',
      retryable: true,
      parentError: cause,
    });
    expect(base).toBeInstanceOf(Error);
    expect(base).toBeInstanceOf(AppError);
    expect(base).toBeInstanceOf(WorkerdError);
    expect(AppError.isAnyAppError(base)).toBe(true);
    expect(AppError.isAppError(base, 'WORKERD_TEST')).toBe(true);
    expect(base.status).toBe(502);
    expect(base.message).toBe('test failure');
    expect(base.parentError).toBe(cause);
    expect(base.retryable).toBe(true);
  });

  it('preserves status, code, message, and exposure on DevContentFailure and DevProjectMemoryFailure', async () => {
    const content400 = new DevContentFailure(400, 'INVALID_REQUEST');
    expect(content400).toBeInstanceOf(WorkerdError);
    expect(content400).toBeInstanceOf(AppError);
    expect(content400.status).toBe(400);
    expect(content400.code).toBe('INVALID_REQUEST');
    expect(content400.message).toBe('INVALID_REQUEST');
    expect(content400.appErrorType).toBe('INVALID_REQUEST');
    expect(content400.exposure).toBe('public');

    const content503 = new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
    expect(content503.exposure).toBe('internal');

    const mem409 = new DevProjectMemoryFailure(409, 'CONFLICT');
    expect(mem409).toBeInstanceOf(WorkerdError);
    expect(mem409.status).toBe(409);
    expect(mem409.code).toBe('CONFLICT');
    expect(mem409.message).toBe('CONFLICT');
    expect(mem409.exposure).toBe('public');

    const res1 = devContentFailure(content400);
    expect(res1.status).toBe(400);
    expect(res1.headers.get('cache-control')).toBe('no-store');
    expect(await res1.json()).toEqual({ error: { code: 'INVALID_REQUEST' } });

    const res2 = devContentFailure(new Error('unexpected'));
    expect(res2.status).toBe(503);
    expect(await res2.json()).toEqual({ error: { code: 'LOCAL_CONTENT_UNAVAILABLE' } });

    const res3 = devMemoryFailure(mem409);
    expect(res3.status).toBe(409);
    expect(await res3.json()).toEqual({ error: { code: 'CONFLICT' } });

    const res4 = devMemoryFailure('string failure');
    expect(res4.status).toBe(503);
    expect(await res4.json()).toEqual({ error: { code: 'LOCAL_MEMORY_UNAVAILABLE' } });
  });

  it('throws WorkerdDatabaseError when DatabaseCapability has no PROJECT_DATABASE binding', () => {
    const cap = new DatabaseCapability({ props: { project: 'acme' } }, {});
    let caught: unknown = null;
    try {
      void cap.query('SELECT 1', []);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WorkerdDatabaseError);
    expect(caught).toBeInstanceOf(WorkerdError);
    expect(AppError.isAppError(caught, 'DATABASE_NOT_BOUND')).toBe(true);
    expect((caught as WorkerdDatabaseError).message).toContain('no database here');
  });
});

describe('DevSecrets and devSecretOf', () => {
  it('resolves secrets from narrowest scope to root', () => {
    const file = {
      '/': { API_KEY: 'root', SHARED: 'yes' },
      '/acme': { API_KEY: 'ns' },
      '/acme/booking': { API_KEY: 'mod' },
    };
    expect(devSecretOf(file, 'acme', 'booking', 'API_KEY')).toBe('mod');
    expect(devSecretOf(file, 'acme', 'other', 'API_KEY')).toBe('ns');
    expect(devSecretOf(file, 'other', 'mod', 'SHARED')).toBe('yes');
    expect(devSecretOf(file, 'acme', 'booking', 'MISSING')).toBeNull();
    expect(devSecretOf(null, 'acme', 'booking', 'API_KEY')).toBeNull();
  });

  it('throws WorkerdSecretError on invalid names, unreadable file, and invalid JSON', async () => {
    const badName = new DevSecrets({ props: { namespace: 'acme', module: 'booking' } }, {});
    await expect(badName.get('notValid')).rejects.toBeInstanceOf(WorkerdSecretError);
    await expect(badName.get('VALID_NAME')).resolves.toBeNull();

    const missing = new DevSecrets(
      { props: { namespace: 'acme', module: 'booking' } },
      { DEV_SECRETS: { fetch: () => Promise.resolve(new Response(null, { status: 404 })) } },
    );
    await expect(missing.get('VALID_NAME')).resolves.toBeNull();

    const unreadable = new DevSecrets(
      { props: { namespace: 'acme', module: 'booking' } },
      { DEV_SECRETS: { fetch: () => Promise.resolve(new Response('denied', { status: 500 })) } },
    );
    await expect(unreadable.get('VALID_NAME')).rejects.toMatchObject({
      appErrorType: 'SECRETS_UNREADABLE',
      status: 503,
    });

    const malformed = new DevSecrets(
      { props: { namespace: 'acme', module: 'booking' } },
      { DEV_SECRETS: { fetch: () => Promise.resolve(new Response('{not json', { status: 200 })) } },
    );
    let jsonErr: unknown = null;
    try {
      await malformed.get('VALID_NAME');
    } catch (error) {
      jsonErr = error;
    }
    expect(jsonErr).toBeInstanceOf(WorkerdSecretError);
    expect((jsonErr as WorkerdSecretError).appErrorType).toBe('SECRETS_INVALID_JSON');
    expect((jsonErr as WorkerdSecretError).parentError).toBeInstanceOf(Error);
  });
});

describe('devShared utilities', () => {
  it('computes SHA-256 hex, quoted ETag, constant-time equality, and key predicates', async () => {
    const digest = await sha256Hex('mosetta');
    expect(digest).toHaveLength(64);
    expect(isHex64(digest)).toBe(true);
    expect(isHex64('short')).toBe(false);
    expect(await quotedSha256('mosetta')).toBe(`"${digest}"`);
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
    expect(utf8ByteLength('привет')).toBe(12);

    expect(isIconObjectKey('icon.json')).toBe(true);
    expect(isIconObjectKey('generation.json')).toBe(true);
    expect(isIconObjectKey('icons/0123456789ab.json')).toBe(true);
    expect(isIconObjectKey('icons/not-hex-1234.json')).toBe(false);
    expect(isIconObjectKey('pages/home/meta.json')).toBe(false);

    const resp = noStoreJson(201, { ok: true });
    expect(resp.status).toBe(201);
    expect(resp.headers.get('cache-control')).toBe('no-store');
    expect(await resp.json()).toEqual({ ok: true });
  });

  it('reads bounded streams and throws on overflow', async () => {
    const makeStream = (parts: Uint8Array[]) => new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    });
    const ok = await readBoundedStream(
      makeStream([new Uint8Array([1, 2]), new Uint8Array([3, 4])]),
      4,
      () => new DevContentFailure(413, 'TOO_LARGE'),
    );
    expect([...ok]).toEqual([1, 2, 3, 4]);

    await expect(
      readBoundedStream(
        makeStream([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]),
        4,
        () => new DevContentFailure(413, 'TOO_LARGE'),
      ),
    ).rejects.toMatchObject({ status: 413, code: 'TOO_LARGE' });
  });
});

describe('devWorker auth and storage pure helpers', () => {
  it('classifies required access for S3, private, content-private, and loopback paths', () => {
    const localUrl = (path: string) => new URL(`http://127.0.0.1:3000${path}`);
    const tunnelUrl = (path: string) => new URL(`https://dev.example.com${path}`);

    expect(requiredAccess(new Request(localUrl('/private/app.js.map')), localUrl('/private/app.js.map'), '/private/app.js.map')).toBeNull();
    expect(requiredAccess(new Request(tunnelUrl('/private/app.js.map')), tunnelUrl('/private/app.js.map'), '/private/app.js.map')).toBe('read');
    expect(requiredAccess(new Request(localUrl('/__mosetta_dev__/status.json')), localUrl('/__mosetta_dev__/status.json'), '/__mosetta_dev__/status.json')).toBeNull();
    expect(requiredAccess(new Request(tunnelUrl('/__mosetta_dev__/status.json')), tunnelUrl('/__mosetta_dev__/status.json'), '/__mosetta_dev__/status.json')).toBe('read');
    expect(requiredAccess(new Request(localUrl('/__mosetta_s3__/public-code/a.js')), localUrl('/__mosetta_s3__/public-code/a.js'), '/__mosetta_s3__/public-code/a.js')).toBeNull();
    expect(requiredAccess(new Request(localUrl('/__mosetta_s3__/public-code/a.js'), { method: 'PUT' }), localUrl('/__mosetta_s3__/public-code/a.js'), '/__mosetta_s3__/public-code/a.js')).toBe('write');
    expect(requiredAccess(new Request(localUrl('/__mosetta_s3__/content/pages/a')), localUrl('/__mosetta_s3__/content/pages/a'), '/__mosetta_s3__/content/pages/a')).toBe('read');
    expect(rawContentWrite(new Request(localUrl('/__mosetta__/content/pages/a'), { method: 'PUT' }), '/__mosetta__/content/pages/a')).toBe(true);
    expect(rawContentWrite(new Request(localUrl('/__mosetta__/content/pages/a'), { method: 'GET' }), '/__mosetta__/content/pages/a')).toBe(false);
  });

  it('ignores foreign endpoints and malformed PROVIDERS JSON in registryOf', () => {
    expect(registryOf({ PROVIDERS: '{bad' }).keys.size).toBe(0);
    const parsed = registryOf({
      PROVIDERS: JSON.stringify([
        {
          name: 'self',
          store: 'content',
          intent: 'read-write',
          connector: {
            transport: 's3',
            endpoint: 'http://127.0.0.1:4000/__mosetta_s3__/',
            bucket: 'content',
            credentials: { accessKeyId: 'SELF', secretAccessKey: 'secret-1' },
          },
        },
        {
          name: 'foreign',
          store: 'content',
          intent: 'read-write',
          connector: {
            transport: 's3',
            endpoint: 'https://r2.example.com/other/',
            bucket: 'content',
            credentials: { accessKeyId: 'FOREIGN', secretAccessKey: 'secret-2' },
          },
        },
      ]),
    });
    expect(parsed.keys.get('SELF')).toEqual({ secret: 'secret-1', write: true });
    expect(parsed.keys.has('FOREIGN')).toBe(false);
  });

  it('maps URL paths to artifact keys, content types, ETags, and CORS headers', () => {
    expect(keyFor('/private/mod.js')).toBe('private/mod.js');
    expect(keyFor('/__mosetta__/content/router.js')).toBe('content-private/router.js');
    expect(keyFor('/__mosetta__/published/home.json')).toBe('content-public/published/home.json');
    expect(keyFor('/assets/main.css')).toBe('public/assets/main.css');
    expect(keyFor('relative')).toBeNull();
    expect(ctypeOf('bundle.mjs')).toBe('text/javascript; charset=utf-8');
    expect(ctypeOf('unknown.bin')).toBe('application/octet-stream');
    expect(diskEtagOf(new Headers({ 'last-modified': 'Mon', 'content-length': '42' }))).toBe('"Mon-42"');

    const wrapped = withCorsHeaders(new Response('ok', { status: 202, headers: { 'x-test': '1' } }));
    expect(wrapped.status).toBe(202);
    expect(wrapped.headers.get('access-control-allow-origin')).toBe('*');
    expect(wrapped.headers.get('x-test')).toBe('1');
  });
});

describe('devProjectMemoryPlan and devContentMutations helpers', () => {
  const baseRow: IMemoryRow = {
    resource_id: 'res-1',
    incarnation: 'inc-1',
    access_version: 1,
    kind: 'notes',
    lookup_key: 'notes/main',
    scope_id: 'common',
    state: 'live',
    rev: 2,
    body: JSON.stringify({ text: 'Hello world', at: '2026-01-01T00:00:00Z', by: 'Developer' }),
  };

  it('plans notes edits, conflicts on duplicate search targets, and validates web resources', () => {
    const edited = applyNotesUpdate(
      { action: 'editNotes', input: { target: { resourceId: 'res-1', incarnation: 'inc-1', accessVersion: 1 }, rev: 2, edits: [{ old: 'world', new: 'Mosetta' }], append: 'Next' } },
      baseRow,
      '2026-01-02T00:00:00Z',
    );
    expect('row' in edited).toBe(true);
    if ('row' in edited) {
      expect(edited.row.rev).toBe(3);
      expect(JSON.parse(edited.row.body)).toMatchObject({ text: 'Hello Mosetta\nNext', by: 'Developer (assistant)' });
    }

    const ambiguous = applyNotesUpdate(
      { action: 'editNotes', input: { target: { resourceId: 'res-1', incarnation: 'inc-1', accessVersion: 1 }, edits: [{ old: 'l', new: 'L' }] } },
      baseRow,
      '2026-01-02T00:00:00Z',
    );
    expect(ambiguous).toMatchObject({ ok: false, code: 'CONFLICT' });

    expect(buildWebResourceBody({ scopeId: 'common', link: { kind: 'web', url: 'https://example.org/docs' } }, '2026-01-02T00:00:00Z')).toMatchObject({
      title: 'example.org',
      href: 'https://example.org/docs',
    });
    expect(buildWebResourceBody({ scopeId: 'common', link: { kind: 'web', url: 'https://user:pass@example.org' } }, '2026-01-02T00:00:00Z')).toBeNull();
    expect(buildWebResourceBody({ scopeId: 'common', link: { kind: 'github', fullName: 'org/repo', installationId: 1 } }, '2026-01-02T00:00:00Z')).toBeNull();
  });

  it('validates content mutation inputs and strips forbidden metadata keys', () => {
    const schemas = createContentSchemas(serverSchemaBuilder);
    expect(isValidMutationInput('delete', { target: { resourceId: 'a', incarnation: 'b', accessVersion: 1 } }, schemas)).toBe(true);
    expect(isValidMutationInput('delete', { target: {}, extra: 1 }, schemas)).toBe(false);
    expect(() => validateContentDocument('pages', { id: 'root', scopeId: 'common' }, schemas)).toThrow();
    expect(resourceTargetOf({ resourceId: 'r', incarnation: 'i', accessVersion: 3, kind: 'pages', name: 'home', state: 'live' })).toEqual({
      resourceId: 'r',
      incarnation: 'i',
      accessVersion: 3,
    });
  });
});
