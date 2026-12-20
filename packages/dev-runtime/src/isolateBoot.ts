// Worker thread spawning, boot handshake, and request dispatch helpers for `NodeWorkerLoader`.
import { Worker } from 'node:worker_threads';
import type { IWorkerCode } from '@mosetta/server/types';
import { DevIsolateError, IntersectionLimitError } from './errors';
import type { IIntersectionLimits } from './errors';
import { handleWorkerMessage } from './isolateMessageHandler';
import type { TNotifyViolation } from './isolateMessageHandler';
import {
  buildCapabilityManifest,
  isOutOfMemoryWorkerError,
  isWasmModule,
  normalizeModuleRelPath,
  sanitizeStaticEnv,
  toLimitOrError,
} from './isolateProtocol';
import type { IPendingRequest, IWarmIsolate, TWorkerMessage } from './isolateProtocol';
import { renderIsolateWorkerSource } from './isolateWorkerSource';

const WORKER_SOURCE = renderIsolateWorkerSource();

interface IPreparedVirtualModules {
  readonly mainModule: string;
  readonly jsModules: Record<string, string>;
  readonly wasmModules: Record<string, Uint8Array>;
}

function prepareVirtualModules(code: IWorkerCode): IPreparedVirtualModules {
  const mainModule = normalizeModuleRelPath(code.mainModule || 'index.js');
  const jsModules: Record<string, string> = {};
  const wasmModules: Record<string, Uint8Array> = {};

  for (const [rawName, mod] of Object.entries(code.modules)) {
    const safeName = normalizeModuleRelPath(rawName);
    if (isWasmModule(mod)) {
      if (safeName === mainModule) {
        throw new DevIsolateError('ISOLATE_MODULE_INVALID', `Main module "${mainModule}" must be JavaScript source`);
      }
      wasmModules[safeName] = new Uint8Array(mod.wasm).slice();
    } else {
      jsModules[safeName] = mod;
    }
  }

  if (!Object.prototype.hasOwnProperty.call(jsModules, mainModule)) {
    throw new DevIsolateError('ISOLATE_MODULE_INVALID', `Isolate main module "${mainModule}" is missing from IWorkerCode.modules`);
  }

  return { mainModule, jsModules, wasmModules };
}

export function createIsolateWorkerThread(
  code: IWorkerCode,
  limits: IIntersectionLimits,
  globalOutbound: IWarmIsolate['globalOutbound'],
): Worker {
  const { mainModule, jsModules, wasmModules } = prepareVirtualModules(code);
  return new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: {
      mainModule,
      jsModules,
      wasmModules,
      staticEnv: sanitizeStaticEnv(code.env),
      limits: {
        maxMemoryMb: limits.maxMemoryMb,
        maxCpuMs: limits.maxCpuMs,
        maxWallMs: limits.maxWallMs,
        maxSubrequests: limits.maxSubrequests,
        allowedNodeBuiltins: limits.allowedNodeBuiltins,
        enforceSsrf: limits.enforceSsrf,
        enforceProcessEnv: limits.enforceProcessEnv,
      },
      allowedOrigins: limits.allowedFetchOrigins,
      outboundMode: globalOutbound === null ? 'denied' : globalOutbound ? 'capability' : 'default',
    },
    resourceLimits: {
      maxOldGenerationSizeMb: limits.maxMemoryMb,
      maxYoungGenerationSizeMb: Math.max(16, Math.min(32, Math.floor(limits.maxMemoryMb / 4))),
    },
  });
}

export interface IBootHooks {
  readonly limits: IIntersectionLimits;
  readonly notifyViolation: TNotifyViolation;
  readonly markDead: (isolate: IWarmIsolate, reason: Error) => void;
  readonly teardownIsolate: (isolate: IWarmIsolate, reason?: Error) => Promise<void>;
}

export function awaitIsolateBoot(isolate: IWarmIsolate, name: string, hooks: IBootHooks): Promise<void> {
  const { worker } = isolate;
  return new Promise<void>((resolveReady, rejectReady) => {
    let settled = false;
    let bootTimer: ReturnType<typeof setTimeout> | null = null;
    const settle = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (bootTimer) clearTimeout(bootTimer);
      if (error) rejectReady(error);
      else resolveReady();
    };

    bootTimer = setTimeout(() => {
      const timeoutErr = hooks.notifyViolation(
        new IntersectionLimitError(
          'WALL_TIMEOUT',
          `Isolate startup exceeded ${hooks.limits.maxWallMs}ms wall-clock limit (CF ∩ VPS intersection)`,
          { maxWallMs: hooks.limits.maxWallMs },
        ),
        name,
      );
      void hooks.teardownIsolate(isolate, timeoutErr);
      settle(timeoutErr);
    }, hooks.limits.maxWallMs);
    bootTimer.unref();

    worker.on('message', (raw: unknown) => {
      if (!raw || typeof raw !== 'object' || !('type' in raw)) return;
      const msg = raw as TWorkerMessage;
      if (msg.type === 'ready') {
        settle();
        return;
      }
      if (msg.type === 'boot-err') {
        const err = toLimitOrError({
          limitCode: msg.limitCode,
          message: msg.message,
          name: msg.name,
          details: msg.details,
        });
        if (err instanceof IntersectionLimitError) hooks.notifyViolation(err, name);
        void hooks.teardownIsolate(isolate, err);
        settle(err);
        return;
      }
      handleWorkerMessage(isolate, msg, hooks.notifyViolation);
    });

    worker.on('error', (error: Error) => {
      const mapped = isOutOfMemoryWorkerError(error)
        ? hooks.notifyViolation(
          new IntersectionLimitError(
            'MEMORY_LIMIT_EXCEEDED',
            `Isolate exceeded ${hooks.limits.maxMemoryMb} MB memory limit (CF ∩ VPS intersection)`,
            { maxMemoryMb: hooks.limits.maxMemoryMb },
          ),
          name,
        )
        : error;
      hooks.markDead(isolate, mapped);
      settle(mapped);
    });

    worker.on('exit', (exitCode: number) => {
      if (!isolate.dead) {
        const exitErr = new DevIsolateError('ISOLATE_EXITED', `Isolate worker exited unexpectedly with code ${exitCode}`);
        hooks.markDead(isolate, exitErr);
        settle(exitErr);
      }
    });
  });
}

export interface IDispatchIsolateRequestOptions {
  readonly id: number;
  readonly origReq: Request;
  readonly bodyBytes: Uint8Array | null;
  readonly bindings: Record<string, unknown>;
  readonly maxWallMs: number;
  readonly notifyViolation: TNotifyViolation;
  readonly teardownIsolate: (isolate: IWarmIsolate, reason?: Error) => Promise<void>;
}

export function dispatchIsolateRequest(
  isolate: IWarmIsolate,
  options: IDispatchIsolateRequestOptions,
): Promise<Response> {
  const { id, origReq, bodyBytes, bindings, maxWallMs, notifyViolation, teardownIsolate } = options;
  const manifest = buildCapabilityManifest(bindings);

  return new Promise<Response>((resolveHead, rejectHead) => {
    const wallTimer = setTimeout(() => {
      const timeoutErr = notifyViolation(
        new IntersectionLimitError(
          'WALL_TIMEOUT',
          `Request exceeded ${maxWallMs}ms wall-clock limit (CF ∩ VPS intersection)`,
          { maxWallMs },
        ),
        isolate.key,
      );
      void teardownIsolate(isolate, timeoutErr);
    }, maxWallMs);
    wallTimer.unref();

    const onAbort = (): void => {
      if (!isolate.dead) isolate.worker.postMessage({ type: 'abort', id });
    };
    const signal = origReq.signal;
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanupAbort = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };

    let completed = false;
    const onComplete = (): void => {
      if (completed) return;
      completed = true;
      clearTimeout(wallTimer);
      cleanupAbort();
      isolate.pending.delete(id);
      if ((isolate.ephemeral || isolate.evicted) && isolate.pending.size === 0) {
        void teardownIsolate(isolate);
      }
    };

    const pending: IPendingRequest = {
      id,
      bindings,
      resolveHead,
      rejectHead,
      clearWallTimer: () => clearTimeout(wallTimer),
      cleanupAbort,
      onComplete,
      headSettled: false,
      streamController: null,
    };
    isolate.pending.set(id, pending);

    isolate.worker.postMessage({
      type: 'req',
      id,
      method: origReq.method,
      url: origReq.url,
      headers: [...origReq.headers.entries()],
      body: bodyBytes,
      manifest,
    });
  });
}
