// Unified React mutation hook with idle/saving/success/error/conflict (409|412) state,
// traceId extraction, and optional ServerAction cache tag invalidation.
import { useCallback, useEffect, useRef, useState } from 'react';
import { extractActionError } from './actionError';
import type { IActionCacheInvalidator, IActionMutationError } from './actionError';

export type TActionMutationStatus = 'idle' | 'saving' | 'success' | 'error' | 'conflict';

export interface IUseActionMutationOptions<TInput, TOutput> {
  readonly execute: (input: TInput) => Promise<TOutput>;
  readonly cache?: IActionCacheInvalidator | null;
  readonly invalidateTags?: readonly string[];
  readonly invalidateOnConflict?: boolean;
  readonly onSuccess?: (data: TOutput, input: TInput) => void;
  readonly onConflict?: (error: IActionMutationError, input: TInput) => void;
  readonly onError?: (error: IActionMutationError, input: TInput) => void;
}

export interface IActionMutationResult<TOutput> {
  readonly ok: boolean;
  readonly data?: TOutput;
  readonly error?: IActionMutationError;
}

export interface IActionMutationState<TInput, TOutput> {
  readonly status: TActionMutationStatus;
  readonly saving: boolean;
  readonly data: TOutput | undefined;
  readonly error: IActionMutationError | null;
  readonly traceId: string | undefined;
  readonly isConflict: boolean;
  readonly run: (input: TInput) => Promise<IActionMutationResult<TOutput>>;
  readonly reset: () => void;
}

interface IMutationSnapshot<TOutput> {
  readonly status: TActionMutationStatus;
  readonly data: TOutput | undefined;
  readonly error: IActionMutationError | null;
}

const INITIAL_SNAPSHOT: IMutationSnapshot<never> = {
  status: 'idle',
  data: undefined,
  error: null,
};

function invalidateIfConfigured(
  cache: IActionCacheInvalidator | null | undefined,
  tags: readonly string[] | undefined,
): void {
  if (cache && tags && tags.length > 0) cache.invalidateTags(tags);
}

/**
 * Wraps an async mutation (e.g. `useServerActionCall(token)` or HTTP write) in a unified
 * `idle` / `saving` / `success` / `error` / `conflict` state machine with `traceId` surfacing
 * and automatic cache tag invalidation.
 */
export function useActionMutation<TInput, TOutput>(
  options: IUseActionMutationOptions<TInput, TOutput>,
): IActionMutationState<TInput, TOutput> {
  const [state, setState] = useState<IMutationSnapshot<TOutput>>(INITIAL_SNAPSHOT);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const runIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reset = useCallback((): void => {
    runIdRef.current += 1;
    setState(INITIAL_SNAPSHOT);
  }, []);

  const run = useCallback(async (input: TInput): Promise<IActionMutationResult<TOutput>> => {
    const runId = runIdRef.current + 1;
    runIdRef.current = runId;
    setState((prev) => ({ status: 'saving', data: prev.data, error: null }));

    try {
      const data = await optionsRef.current.execute(input);
      const current = optionsRef.current;
      invalidateIfConfigured(current.cache, current.invalidateTags);
      if (mountedRef.current && runIdRef.current === runId) {
        setState({ status: 'success', data, error: null });
      }
      current.onSuccess?.(data, input);
      return { ok: true, data };
    } catch (caught) {
      // safe: normalize rejected mutation into structured error/conflict state with traceId
      const error = extractActionError(caught);
      const current = optionsRef.current;
      if (error.isConflict && current.invalidateOnConflict) {
        invalidateIfConfigured(current.cache, current.invalidateTags);
      }
      if (mountedRef.current && runIdRef.current === runId) {
        setState((prev) => ({
          status: error.isConflict ? 'conflict' : 'error',
          data: prev.data,
          error,
        }));
      }
      if (error.isConflict) current.onConflict?.(error, input);
      current.onError?.(error, input);
      return { ok: false, error };
    }
  }, []);

  return {
    status: state.status,
    saving: state.status === 'saving',
    data: state.data,
    error: state.error,
    traceId: state.error?.traceId,
    isConflict: state.status === 'conflict',
    run,
    reset,
  };
}
