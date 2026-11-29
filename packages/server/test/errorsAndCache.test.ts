import { AppError } from '@mosetta/core';
import { describe, expect, it } from 'vitest';
import { sqliteParameterOf } from '../src/database/projectDatabase';
import {
  ArtifactIntegrityMismatch,
  BlueprintManifestUnreadable,
  DatabaseParameterError,
  SealingKeyError,
  SecretStoreError,
  SecretValidationError,
  ServerError,
  ServerProtocolError,
  SsrTimeoutError,
} from '../src/errors';
import { parseRecomposeRefs, parseRecomposeTar } from '../src/factory/recomposeCodec';
import { readCapped } from '../src/internal/httpHelpers';
import { ByteBudgetCache, LruCache } from '../src/internal/lruCache';
import { aesGcmSealer, MemorySecrets, ProjectSecrets, StoreSecrets } from '../src/secrets';
import { blueprintManifestOf } from '../src/siteComposition';

describe('ServerError domain hierarchy', () => {
  it('derives all server domain errors from ServerError and AppError with cross-realm tags', () => {
    const instances = [
      { err: new ArtifactIntegrityMismatch(), tag: 'ARTIFACT_INTEGRITY_MISMATCH', status: 502 },
      { err: new BlueprintManifestUnreadable('down'), tag: 'BLUEPRINT_MANIFEST_UNREADABLE', status: 503 },
      { err: new SealingKeyError('bad key'), tag: 'SEALING_KEY_ERROR', status: 500 },
      { err: new SecretValidationError('bad name'), tag: 'SECRET_VALIDATION_ERROR', status: 400 },
      { err: new SecretStoreError('read failed'), tag: 'SECRET_STORE_ERROR', status: 502 },
      { err: new SsrTimeoutError('deadline'), tag: 'SSR_TIMEOUT', status: 504 },
      { err: new DatabaseParameterError('bad param'), tag: 'INVALID_DATABASE_PARAMETER', status: 400 },
      { err: new ServerProtocolError({ message: 'boom', status: 413, appErrorType: 'PAYLOAD_TOO_LARGE' }), tag: 'PAYLOAD_TOO_LARGE', status: 413 },
    ];
    for (const { err, tag, status } of instances) {
      expect(err).toBeInstanceOf(ServerError);
      expect(err).toBeInstanceOf(AppError);
      expect(AppError.isAnyAppError(err)).toBe(true);
      expect(AppError.isAppError(err, tag)).toBe(true);
      expect(err.status).toBe(status);
    }
  });

  it('throws typed ServerError subclasses from sealing, secrets, database, manifest, and recompose boundaries', async () => {
    const shortKey = aesGcmSealer(() => Promise.resolve(btoa('too-short')));
    await expect(shortKey.seal('v', 'p')).rejects.toBeInstanceOf(SealingKeyError);
    await expect(aesGcmSealer(() => Promise.resolve(btoa('x'.repeat(32)))).open('plain', 'p')).rejects.toBeInstanceOf(ServerProtocolError);

    const secrets = new ProjectSecrets(new MemorySecrets(), aesGcmSealer(() => Promise.resolve(btoa('x'.repeat(32)))));
    await expect(secrets.resolve('p', 'ns', 'mod', 'bad-name')).rejects.toBeInstanceOf(SecretValidationError);
    await expect(secrets.hold('p', 'bad-name', 'v', null)).rejects.toBeInstanceOf(SecretValidationError);

    const brokenStore = new StoreSecrets({
      get: () => Promise.resolve(new Response('err', { status: 500 })),
      put: () => Promise.resolve(new Response('err', { status: 500 })),
    });
    await expect(brokenStore.list('bad/id')).rejects.toBeInstanceOf(SecretValidationError);
    await expect(brokenStore.list('ok-id')).rejects.toBeInstanceOf(SecretStoreError);

    expect(() => sqliteParameterOf({ unsupported: true })).toThrow(DatabaseParameterError);
    expect(() => parseRecomposeRefs('{"ids":[]}')).toThrow(ServerProtocolError);
    expect(() => parseRecomposeTar(new Uint8Array(0))).toThrow(ServerProtocolError);
    await expect(readCapped(new Response('12345'), 3)).rejects.toBeInstanceOf(ServerProtocolError);
    await expect(blueprintManifestOf({ get: () => Promise.resolve(new Response('down', { status: 502 })) }))
      .rejects.toBeInstanceOf(BlueprintManifestUnreadable);
  });
});

describe('LruCache and ByteBudgetCache', () => {
  it('evicts the least recently used entry in LruCache', () => {
    const cache = new LruCache<string, number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.get('a')).toBe(1); // promotes 'a'
    cache.set('c', 3); // evicts 'b'
    expect(cache.has('a')).toBe(true);
    expect(cache.has('b')).toBe(false);
    expect(cache.has('c')).toBe(true);
    expect(cache.size).toBe(2);
  });

  it('tracks bytes, skips entries larger than half the budget, and evicts oldest in ByteBudgetCache', () => {
    const cache = new ByteBudgetCache<string, string>(100);
    expect(cache.set('huge', 'x', 51)).toBe(false);
    expect(cache.size).toBe(0);
    expect(cache.set('a', 'A', 40)).toBe(true);
    expect(cache.set('b', 'B', 40)).toBe(true);
    expect(cache.get('a')).toBe('A'); // promotes 'a'
    expect(cache.set('c', 'C', 40)).toBe(true); // evicts 'b' (total 80 <= 100)
    expect(cache.has('a')).toBe(true);
    expect(cache.has('b')).toBe(false);
    expect(cache.has('c')).toBe(true);
    expect(cache.bytes).toBe(80);
  });
});
