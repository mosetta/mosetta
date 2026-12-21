import { describe, expect, it, vi } from 'vitest';
import { FactoryGate } from '@mosetta/server/factoryGate';
import type { IHostStoreGrant } from '@mosetta/server/storeGrant';
import type { IStoreCapability, IStoreConnector } from '@mosetta/stores';
import worker, { StoreCapability } from '../src/worker';
import { AppError } from '@mosetta/core';
import { DatabaseCapability } from '../src/database';
import { WorkerdDatabaseError, WorkerdError } from '../src/errors';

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

describe('Cloudflare Worker entrypoint', () => {
  it('reuses the warm gate while creating fresh RPC capabilities from each request context', async () => {
    const provider: IStoreConnector = {
      name: 'local',
      store: 'content',
      intent: 'read',
      connector: { transport: 's3', endpoint: 'https://store.example/', bucket: 'content' },
    };
    const env = {};
    const createGate = vi.spyOn(FactoryGate, 'fromEnv');
    const delegate = vi.spyOn(FactoryGate.prototype, 'fetch').mockImplementation(async (request, _env, grant) => {
      const capability = grant?.({ provider, mode: 'read' }, request, 'action') as IStoreCapability;
      return capability.get('pages/index/page.json');
    });
    try {
      for (const project of ['alpha', 'beta']) {
        const response = await worker.fetch(new Request('https://site.example/'), env, {
          exports: {
            StoreCapability: ({ props }: { props: IHostStoreGrant }) => {
              expect(props).toMatchObject({ provider, mode: 'read', view: 'action' });
              return new StoreCapability({ props: { ...props, managedRead: { fetch: () => Promise.resolve(new Response(project)) } } }, env);
            },
          },
        });
        expect(await response.text()).toBe(project);
      }
      expect(createGate).toHaveBeenCalledTimes(1);
      expect(delegate).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('keeps private reads on their granted host port and refuses direct managed writes', async () => {
    const requests: unknown[] = [];
    const props: IHostStoreGrant = {
      provider: {
        name: 'local', store: 'content', intent: 'read-write',
        connector: { transport: 's3', endpoint: 'https://store.example/', bucket: 'content' },
      },
      mode: 'read-write',
      view: 'action',
      managedRead: { async fetch(request) {
        requests.push(await request.json());
        return new URL(request.url).pathname === '/get'
          ? new Response(null, { status: 304 })
          : Response.json([{ Key: 'pages/one' }]);
      } },
    };
    const capability = new StoreCapability({ props }, {});
    expect((await capability.conditionalGet('pages/one', '"v1"')).status).toBe(304);
    expect(await capability.list('pages/')).toEqual([{ Key: 'pages/one' }]);
    expect(() => capability.put('pages/one', 'body')).toThrow('Managed writes');
    expect(() => capability.delete('pages/one')).toThrow('Managed writes');
    expect(requests).toMatchObject([{ key: 'pages/one', etag: '"v1"' }, { prefix: 'pages/' }]);
  });
});
