import { AppError } from '@mosetta/core';
import { describe, expect, it } from 'vitest';
import {
  BrowserForgeError,
  createPortEvaluate,
  crypto as browserCrypto,
  ForgeBuildError,
  ForgeFsError,
  ForgeLockError,
  MutableMemoryFileSystem,
  PackageStore,
  verifyIntegrity,
} from '../src/browser-forge';

describe('@mosetta/browser-forge: error hierarchy', () => {
  it('constructs BrowserForgeError and subclasses as AppError instances with type tags', () => {
    const base = new BrowserForgeError({ message: 'generic forge error', code: 'EFORGE', retryable: true });
    expect(base).toBeInstanceOf(AppError);
    expect(base).toBeInstanceOf(BrowserForgeError);
    expect(AppError.isAnyAppError(base)).toBe(true);
    expect(AppError.isAppError(base, 'BROWSER_FORGE_ERROR')).toBe(true);
    expect(base.code).toBe('EFORGE');
    expect(base.status).toBe(500);
    expect(base.retryable).toBe(true);

    const lockErr = new ForgeLockError('registry down', { status: 503, retryable: true, details: { pkg: 'clsx' } });
    expect(lockErr).toBeInstanceOf(BrowserForgeError);
    expect(AppError.isAppError(lockErr, 'FORGE_LOCK_ERROR')).toBe(true);
    expect(lockErr.status).toBe(503);
    expect(lockErr.retryable).toBe(true);
    expect(lockErr.details).toEqual({ pkg: 'clsx' });

    const fsErr = ForgeFsError.enoent('/palette/missing.ts');
    expect(fsErr).toBeInstanceOf(BrowserForgeError);
    expect(AppError.isAppError(fsErr, 'FORGE_FS_ERROR')).toBe(true);
    expect(fsErr.code).toBe('ENOENT');
    expect(fsErr.status).toBe(404);
    expect(fsErr.message).toBe('ENOENT: /palette/missing.ts');

    const defaultFsErr = new ForgeFsError('disk full');
    expect(defaultFsErr.code).toBe('EIO');
    expect(defaultFsErr.status).toBe(500);

    const cause = new ForgeFsError('missing file', { code: 'ENOENT' });
    const buildErr = new ForgeBuildError('worker crashed', { retryable: true, parentError: cause });
    expect(buildErr).toBeInstanceOf(BrowserForgeError);
    expect(AppError.isAppError(buildErr, 'FORGE_BUILD_ERROR')).toBe(true);
    expect(buildErr.retryable).toBe(true);
    expect(buildErr.parentError).toBe(cause);
  });

  it('throws typed domain errors from runtime boundaries instead of raw Error', async () => {
    expect(() => browserCrypto.createHash('md5')).toThrow(ForgeBuildError);

    const mfs = new MutableMemoryFileSystem();
    try {
      mfs.readFile('/missing.txt');
      expect.unreachable('expected ForgeFsError');
    } catch (err) {
      expect(err).toBeInstanceOf(ForgeFsError);
      expect((err as ForgeFsError).code).toBe('ENOENT');
    }
    expect(() => mfs.readDir('/missing')).toThrow(ForgeFsError);
    expect(() => mfs.realPath('/missing')).toThrow(ForgeFsError);

    const payload = new TextEncoder().encode('hello');
    await expect(verifyIntegrity(payload, 'not-a-valid-sri-without-dash'.replace(/-/g, ''), 'pkg@1.0.0'))
      .rejects.toThrow(ForgeLockError);
    await expect(verifyIntegrity(payload, 'md5-abc', 'pkg@1.0.0'))
      .rejects.toThrow(ForgeLockError);
    await expect(verifyIntegrity(payload, 'sha256-wrongdigest', 'pkg@1.0.0'))
      .rejects.toThrow(ForgeLockError);

    const store = new PackageStore({
      tarballUrl: (name, ver) => `https://forge.test/${name}/${ver}.tgz`,
      fetchImpl: () => Promise.resolve(new Response(null, { status: 503 })),
    });
    await expect(store.hydratePackages(mfs, '/palette', [
      { name: 'broken', version: '1.0.0', depPath: 'broken@1.0.0', integrity: null, dirRel: 'node_modules/.pnpm/broken@1.0.0/node_modules/broken' },
    ])).rejects.toMatchObject({
      appErrorType: 'FORGE_LOCK_ERROR',
      retryable: true,
      status: 503,
    });

    const { port1, port2 } = new MessageChannel();
    port2.onmessage = (ev: MessageEvent) => {
      const { id } = ev.data as { id: number };
      port2.postMessage({ id, ok: false, error: 'boom in sandbox' });
    };
    const evaluate = createPortEvaluate(port1, 1000);
    await expect(evaluate('export const x = 1;')).rejects.toThrow(ForgeBuildError);
    port1.close();
    port2.close();
  });
});
