import { useCallback, useEffect, useState } from 'react';
import { useDi, useDiOptional, useIsPreviewMode } from '@mosetta/react';
import { EXTENSION_POINT_CLIENT_TOKEN } from '@mosetta/runtime/client';
import type { IExtensionPointClient } from '@mosetta/runtime/client';
import { EXTENSION_POINT_PATH } from '@mosetta/server-action/core';
import type { IExtensionPointItem, IExtensionPointResponse } from '@mosetta/server-action/core';
import { EXECUTION_ENV_TOKEN } from '@mosetta/server-action/internal';

/** Options for `useExtensionPoint()`. */
export interface IUseExtensionPointOptions<TIn = Record<string, unknown>> {
  /** Namespaced data extension point identifier (for example `'mosetta.entity-badges'`). */
  readonly point: string;
  /** Batch input forwarded to every authorized provider action. */
  readonly input?: TIn;
  /** Set to `false` to skip querying until required inputs are ready. Default: `true`. */
  readonly enabled?: boolean;
  /** Explicitly opt in to running inside editor preview mode (default: `false`). */
  readonly allowInPreview?: boolean;
}

/** Reactive state returned by `useExtensionPoint()`. */
export interface IExtensionPointState<TData = unknown> {
  readonly status: 'idle' | 'loading' | 'success' | 'error';
  readonly results: readonly IExtensionPointItem<TData>[];
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly reload: () => void;
}

const EMPTY_RESULTS: readonly IExtensionPointItem<never>[] = [];

function defaultExtensionPointClient(): IExtensionPointClient {
  return {
    async query({ point, input, signal }) {
      const response = await fetch(EXTENSION_POINT_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ point, input: input ?? {} }),
        signal,
      });
      const body: unknown = await response.json().catch(() => null);
      return { ok: response.ok, status: response.status, body };
    },
  };
}

function stableInputKey(input: unknown): string {
  try {
    return JSON.stringify(input ?? {}) ?? '{}';
  } catch {
    // fallback: unserializable input falls back to empty object payload
    return '{}';
  }
}

function extractError(body: unknown, status: number): { readonly code: string; readonly message: string } {
  const err = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  return {
    code: typeof err?.code === 'string' ? err.code : `HTTP_${status}`,
    message: typeof err?.message === 'string' ? err.message : `Extension point query failed (${status})`,
  };
}

/**
 * Queries all authorized providers of a data extension point in a single host batch request.
 * Blocked by default in preview mode (`useIsPreviewMode() === true`) unless `allowInPreview: true`.
 */
export function useExtensionPoint<TIn = Record<string, unknown>, TData = unknown>(
  options: IUseExtensionPointOptions<TIn>,
): IExtensionPointState<TData> {
  const { point, input, enabled = true, allowInPreview = false } = options;
  const env = useDi(EXECUTION_ENV_TOKEN);
  const injectedClient = useDiOptional(EXTENSION_POINT_CLIENT_TOKEN);
  const previewBlocked = useIsPreviewMode() && !allowInPreview;
  const serializedInput = stableInputKey(input);
  const [reloadCount, setReloadCount] = useState(0);
  const [state, setState] = useState<Omit<IExtensionPointState<TData>, 'reload'>>({
    status: 'idle',
    results: EMPTY_RESULTS,
    error: null,
  });

  const reload = useCallback(() => {
    setReloadCount((n) => n + 1);
  }, []);

  useEffect(() => {
    if (previewBlocked || !enabled || env === 'server' || !point) {
      setState({ status: 'idle', results: EMPTY_RESULTS, error: null });
      return undefined;
    }
    const controller = new AbortController();
    const client = injectedClient ?? defaultExtensionPointClient();
    const parsedInput: unknown = JSON.parse(serializedInput);
    setState((prev) => ({ status: 'loading', results: prev.results, error: null }));
    void client.query({ point, input: parsedInput, signal: controller.signal }).then((reply) => {
      if (controller.signal.aborted) return;
      if (!reply.ok) {
        setState({ status: 'error', results: EMPTY_RESULTS, error: extractError(reply.body, reply.status) });
        return;
      }
      const payload = reply.body as Partial<IExtensionPointResponse<TData>> | null;
      const results = Array.isArray(payload?.results) ? payload.results : EMPTY_RESULTS;
      setState({ status: 'success', results, error: null });
    }, (caught: unknown) => {
      if (controller.signal.aborted) return;
      setState({
        status: 'error',
        results: EMPTY_RESULTS,
        error: { code: 'NETWORK_ERROR', message: caught instanceof Error ? caught.message : String(caught) },
      });
    });
    return () => controller.abort();
  }, [point, serializedInput, enabled, previewBlocked, env, injectedClient, reloadCount]);

  return { ...state, reload };
}
