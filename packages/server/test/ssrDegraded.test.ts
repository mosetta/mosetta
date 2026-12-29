import { describe, expect, it, vi } from 'vitest';
import { ServerProtocolError } from '../src/errors';
import { renderShellDocument } from '../src/ssr/shellHtml';
import type { IShellOptions, ISsrBinding } from '../src/ssr/types';

const root = '@mosetta/editor@1.0.0/page';
const tile = '@example/docs@1.0.0/article';
const options: IShellOptions = {
  app: { Component: () => null },
  envelope: { reference: root, hostBase: 'https://code.test/', ssrRendered: true },
  boot: { loaderPath: null, entryLinks: [], entryPaths: [], preloadPaths: [], scriptEntries: null, stylePaths: [] },
  preview: false,
};

describe('SSR error reporting', () => {
  it('marks only the failing render even when the error arrives while draining the stream', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const binding: ISsrBinding = {
      substitutions: {},
      renderShell(request) {
        return Promise.resolve(new ReadableStream({
          async pull(controller) {
            await request.waitHead();
            if (request.preview) {
              request.onError(new ServerProtocolError({
                appErrorType: 'REACT_TILE_NOT_FOUND', message: 'Cannot find module', details: { reference: tile },
              }));
            }
            controller.enqueue(new TextEncoder().encode('<html><body></body></html>'));
            controller.close();
          },
        }));
      },
    };
    try {
      const request = new Request('https://docs.test/');
      const [broken, whole] = await Promise.all([
        renderShellDocument(binding, request, { ...options, preview: true }),
        renderShellDocument(binding, request, options),
      ]);
      const traceId = broken.headers.get('x-mosetta-trace-id');
      expect(traceId).toBeTruthy();
      expect(log).toHaveBeenCalledWith('[mosetta ssr] render error', expect.objectContaining({
        appErrorType: 'REACT_TILE_NOT_FOUND', traceId, tile,
      }));
      expect(broken.headers.get('x-mosetta-degraded')).toBe('1');
      expect(broken.headers.get('cache-control')).toBe('no-store');
      expect(whole.headers.has('x-mosetta-degraded')).toBe(false);
      expect(whole.headers.has('cache-control')).toBe(false);
    } finally {
      log.mockRestore();
    }
  });
});

describe('SSR timer ownership', () => {
  it('releases head and deadline timers even if the renderer throws or exits early', async () => {
    vi.useFakeTimers();
    try {
      for (const sync of [true, false]) {
        const response = renderShellDocument({
          substitutions: {},
          renderShell(request) {
            request.channel.beginAction();
            if (sync) throw new Error('sync');
            return Promise.reject(new Error('async'));
          },
        }, new Request('https://docs.test/'), options);
        await expect(response).rejects.toThrow(sync ? 'sync' : 'async');
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels the delayed abort when a forced shell finishes in the grace period', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const response = renderShellDocument({
        substitutions: {},
        async renderShell(request) {
          request.signal.addEventListener('abort', () => controller.abort());
          request.channel.beginAction();
          await request.waitHead();
          request.channel.completeAction();
          return new ReadableStream({
            start(stream) {
              stream.close();
            },
          });
        },
      }, new Request('https://docs.test/'), options);
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await response).headers.get('x-mosetta-degraded')).toBe('1');
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(controller.signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
