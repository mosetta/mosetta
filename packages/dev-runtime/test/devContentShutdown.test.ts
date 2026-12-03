import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryDevRuntime } from '../src/dev-runtime';
import { DEV_CONTENT_PROFILE, DevContentFailure, DevContentProject } from '../src/devContent';
import type { IDevContentEnv } from '../src/devContent';
import type { IFetcher } from '../src/diskFetcher';
import { openNodeSqlStorage } from '../src/nodeSqlStorage';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function emptyDirFetcher(): IFetcher {
  return {
    fetch: () => Promise.resolve(new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })),
  };
}

function createContentEnv(overrides: Partial<IDevContentEnv> = {}): IDevContentEnv {
  return {
    DEV_CONTENT_PROFILE,
    DEV_CONTENT_ROOT: 'a'.repeat(64),
    DEV_CONTENT_BOOTSTRAP: 'b'.repeat(96),
    DEV_CONTENT_BOOTSTRAP_EXPIRES: String(Date.now() + 60_000),
    PAGES: emptyDirFetcher(),
    PREFABS: emptyDirFetcher(),
    APP: emptyDirFetcher(),
    ...overrides,
  };
}

describe('DevContentProject shutdown lifecycle', () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('closes cleanly with zero unhandled rejections while transport.list in runInitialInventory is pending', async () => {
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const storage = openNodeSqlStorage(':memory:');
    const pagesStarted = createDeferred<void>();
    const pagesGate = createDeferred<Response>();

    const project = new DevContentProject(storage, createContentEnv({
      PAGES: {
        fetch: (input) => {
          const url = typeof input === 'string' ? input : input.url;
          if (new URL(url).pathname === '/') {
            pagesStarted.resolve();
            return pagesGate.promise;
          }
          return Promise.resolve(new Response(null, { status: 404 }));
        },
      },
    }));

    // Wait until `runInitialInventory` has written initial active state and suspended on `transport.list('pages/')`.
    await pagesStarted.promise;

    const closePromise = project.close();
    expect(project.close()).toBe(closePromise);

    // Resolve the pending directory listing while `close()` is waiting on `ready`.
    pagesGate.resolve(new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }));
    await closePromise;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(rejections).toEqual([]);
    // SQLite storage must be closed only after `close()` settles.
    expect(() => storage.sql.exec('SELECT 1')).toThrow(/not open/i);
  });

  it('aborts post-close entity reads and persistence writes cleanly when transport.list resolves with entries', async () => {
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const storage = openNodeSqlStorage(':memory:');
    const pagesStarted = createDeferred<void>();
    const pagesGate = createDeferred<Response>();
    const readUrls: string[] = [];

    const project = new DevContentProject(storage, createContentEnv({
      PAGES: {
        fetch: (input) => {
          const url = typeof input === 'string' ? input : input.url;
          const pathname = new URL(url).pathname;
          if (pathname === '/') {
            pagesStarted.resolve();
            return pagesGate.promise;
          }
          readUrls.push(pathname);
          return Promise.resolve(new Response(JSON.stringify({ scopeId: 'common', accessVersion: 1, live: null }), { status: 200 }));
        },
      },
    }));

    await pagesStarted.promise;
    const closePromise = project.close();
    // Returning a directory entry exercises the `transport.read(...)` / `check()` path post-close.
    pagesGate.resolve(new Response(JSON.stringify([{ name: 'home', type: 'directory' }]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    await closePromise;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(rejections).toEqual([]);
    expect(readUrls).toEqual([]);
  });

  it('handles post-close API calls gracefully without touching closed SQLite', async () => {
    const storage = openNodeSqlStorage(':memory:');
    const project = new DevContentProject(storage, createContentEnv());
    await project.close();

    const principal = { session: 'c'.repeat(64), root: 'a'.repeat(64), expiresAtMs: Date.now() + 60_000 };
    expect(await project.authorize(principal)).toBe(false);
    expect(await project.bootstrap('b'.repeat(96))).toEqual({ error: { status: 503, code: 'LOCAL_CONTENT_UNAVAILABLE' } });
    expect(await project.context(null, false)).toBeNull();
    expect(await project.command(principal, { action: 'create', input: { kind: 'pages', name: 'p', scopeId: 'common', document: {} } })).toEqual({
      status: 503,
      body: { error: { code: 'LOCAL_CONTENT_UNAVAILABLE' } },
    });
    expect(await project.revokeSession(principal)).toEqual({
      status: 503,
      body: { error: { code: 'LOCAL_CONTENT_UNAVAILABLE' } },
    });
    await expect(project.target('pages', 'home')).rejects.toBeInstanceOf(DevContentFailure);
    await expect(project.publicPublished()).rejects.toBeInstanceOf(DevContentFailure);
  });

  it('closes createMemoryDevRuntime with contentProfile immediately without unhandled rejections', async () => {
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    for (let i = 0; i < 3; i += 1) {
      const runtime = await createMemoryDevRuntime({
        files: { 'public/modules.json': '[]', 'private/modules.json': '[]' },
        content: { 'config.json': '{"namespace":"shutdown-test"}' },
        contentProfile: {
          root: 'd'.repeat(64),
          bootstrap: 'e'.repeat(96),
          expiresAtMs: Date.now() + 60_000,
        },
      });
      await runtime.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rejections).toEqual([]);
  });
});
