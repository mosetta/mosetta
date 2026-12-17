// Optimistic revision synchronization hook built over useActionMutation (409/412 + traceId + cache invalidation).
import { useCallback, useEffect, useRef, useState } from 'react';
import { useActionMutation } from './useActionMutation';
import type { IActionCacheInvalidator, IActionMutationError } from './actionError';
import type { IActionMutationResult, TActionMutationStatus } from './useActionMutation';

export interface IUseRevisionSyncOptions<TInput, TOutput> {
  readonly initialRevision: number;
  readonly save: (input: TInput, expectedRevision: number) => Promise<TOutput>;
  readonly revisionOf?: (output: TOutput) => number | undefined;
  readonly reload?: () => Promise<number | void> | number | void;
  readonly cache?: IActionCacheInvalidator | null;
  readonly invalidateTags?: readonly string[];
  readonly invalidateOnConflict?: boolean;
  readonly onSaved?: (output: TOutput, nextRevision: number) => void;
  readonly onConflict?: (error: IActionMutationError) => void;
  readonly onError?: (error: IActionMutationError) => void;
}

export interface IRevisionSyncState<TInput, TOutput> {
  readonly revision: number;
  readonly status: TActionMutationStatus;
  readonly saving: boolean;
  readonly reloading: boolean;
  readonly error: IActionMutationError | null;
  readonly traceId: string | undefined;
  readonly isConflict: boolean;
  readonly save: (input: TInput) => Promise<IActionMutationResult<TOutput>>;
  readonly reload: () => Promise<void>;
  readonly syncRevision: (nextRevision: number) => void;
  readonly reset: () => void;
}

/**
 * Coordinates optimistic-concurrency writes (`expectedRevision`) with automatic revision
 * advancement, `409`/`412` conflict detection with `traceId`, cache invalidation, and `reload()`.
 */
export function useRevisionSync<TInput, TOutput>(
  options: IUseRevisionSyncOptions<TInput, TOutput>,
): IRevisionSyncState<TInput, TOutput> {
  const [revision, setRevision] = useState(options.initialRevision);
  const [reloading, setReloading] = useState(false);
  const revisionRef = useRef(revision);
  revisionRef.current = revision;

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const mutation = useActionMutation<TInput, TOutput>({
    execute: (input: TInput) => optionsRef.current.save(input, revisionRef.current),
    cache: options.cache,
    invalidateTags: options.invalidateTags,
    invalidateOnConflict: options.invalidateOnConflict ?? true,
    onSuccess: (output) => {
      const explicit = optionsRef.current.revisionOf?.(output);
      const nextRev = typeof explicit === 'number' && Number.isFinite(explicit)
        ? explicit
        : revisionRef.current + 1;
      revisionRef.current = nextRev;
      setRevision(nextRev);
      optionsRef.current.onSaved?.(output, nextRev);
    },
    onConflict: (err) => {
      optionsRef.current.onConflict?.(err);
    },
    onError: (err) => {
      optionsRef.current.onError?.(err);
    },
  });

  const prevInitialRef = useRef(options.initialRevision);

  useEffect(() => {
    if (options.initialRevision !== prevInitialRef.current) {
      prevInitialRef.current = options.initialRevision;
      if (!mutation.isConflict) {
        revisionRef.current = options.initialRevision;
        setRevision(options.initialRevision);
      }
    }
  }, [options.initialRevision, mutation.isConflict]);

  const syncRevision = useCallback((nextRevision: number): void => {
    revisionRef.current = nextRevision;
    setRevision(nextRevision);
  }, []);

  const reload = useCallback(async (): Promise<void> => {
    setReloading(true);
    try {
      const current = optionsRef.current;
      if (current.cache && current.invalidateTags?.length) {
        current.cache.invalidateTags(current.invalidateTags);
      }
      const next = await current.reload?.();
      if (mountedRef.current) {
        if (typeof next === 'number' && Number.isFinite(next)) {
          revisionRef.current = next;
          setRevision(next);
        }
        mutation.reset();
      }
    } finally {
      if (mountedRef.current) setReloading(false);
    }
  }, [mutation.reset]);

  return {
    revision,
    status: mutation.status,
    saving: mutation.saving,
    reloading,
    error: mutation.error,
    traceId: mutation.traceId,
    isConflict: mutation.isConflict,
    save: mutation.run,
    reload,
    syncRevision,
    reset: mutation.reset,
  };
}
