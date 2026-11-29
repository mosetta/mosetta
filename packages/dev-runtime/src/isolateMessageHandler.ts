import { IntersectionLimitError } from './errors';
import { handleCapabilityRpc } from './isolateCapabilityRpc';
import { NULL_BODY_STATUSES, toLimitOrError } from './isolateProtocol';
import type {
  IPendingRequest,
  IWarmIsolate,
  IWorkerReqErrMsg,
  IWorkerResErrMsg,
  IWorkerResHeadMsg,
  TWorkerMessage,
} from './isolateProtocol';

export type TNotifyViolation = (error: IntersectionLimitError, isolateName: string) => IntersectionLimitError;

function handleReqErr(
  isolate: IWarmIsolate,
  pending: IPendingRequest,
  options: { readonly msg: IWorkerReqErrMsg; readonly notifyViolation: TNotifyViolation },
): void {
  const { msg, notifyViolation } = options;
  const err = toLimitOrError({
    limitCode: msg.limitCode,
    message: msg.message,
    name: msg.name,
    details: msg.details,
  });
  if (err instanceof IntersectionLimitError) {
    notifyViolation(err, isolate.key);
  }
  pending.onComplete();
  if (!pending.headSettled) {
    pending.headSettled = true;
    pending.rejectHead(err);
  }
}

function handleResHead(isolate: IWarmIsolate, pending: IPendingRequest, msg: IWorkerResHeadMsg): void {
  const headers = new Headers();
  for (const [k, v] of msg.headers) headers.append(k, v);

  if (!msg.hasBody || NULL_BODY_STATUSES.has(msg.status)) {
    pending.headSettled = true;
    pending.onComplete();
    pending.resolveHead(new Response(null, { status: msg.status, statusText: msg.statusText, headers }));
    return;
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      pending.streamController = controller;
    },
    cancel() {
      pending.streamController = null;
      if (!isolate.dead) {
        isolate.worker.postMessage({ type: 'abort', id: pending.id });
      }
      pending.onComplete();
    },
  });
  pending.headSettled = true;
  pending.resolveHead(new Response(stream, { status: msg.status, statusText: msg.statusText, headers }));
}

function handleResErr(
  isolate: IWarmIsolate,
  pending: IPendingRequest,
  options: { readonly msg: IWorkerResErrMsg; readonly notifyViolation: TNotifyViolation },
): void {
  const { msg, notifyViolation } = options;
  const err = toLimitOrError({ limitCode: msg.limitCode, message: msg.message, details: msg.details });
  if (err instanceof IntersectionLimitError) {
    notifyViolation(err, isolate.key);
  }
  const controller = pending.streamController;
  pending.streamController = null;
  pending.onComplete();
  if (controller) {
    try {
      controller.error(err);
    } catch {
      // safe: ignore already errored or closed stream controller.
    }
  }
}

function handleResChunk(pending: IPendingRequest, chunk: Uint8Array): void {
  if (!pending.streamController) return;
  try {
    pending.streamController.enqueue(chunk);
  } catch {
    // safe: consumer cancelled or closed the response stream.
    pending.streamController = null;
    pending.onComplete();
  }
}

function handleResEnd(pending: IPendingRequest): void {
  const controller = pending.streamController;
  pending.streamController = null;
  pending.onComplete();
  if (!controller) return;
  try {
    controller.close();
  } catch {
    // safe: ignore already closed response stream controller.
  }
}

type TPendingWorkerMessage = Exclude<
  TWorkerMessage,
  { readonly type: 'cap-req' | 'cap-cancel' | 'ready' | 'boot-err' }
>;

function handlePendingWorkerMessage(
  isolate: IWarmIsolate,
  msg: TPendingWorkerMessage,
  notifyViolation: TNotifyViolation,
): void {
  const pending = isolate.pending.get(msg.id);
  if (!pending) return;
  switch (msg.type) {
    case 'req-err':
      handleReqErr(isolate, pending, { msg, notifyViolation });
      return;
    case 'res-head':
      handleResHead(isolate, pending, msg);
      return;
    case 'res-chunk':
      handleResChunk(pending, msg.chunk);
      return;
    case 'res-end':
      handleResEnd(pending);
      return;
    case 'res-err':
      handleResErr(isolate, pending, { msg, notifyViolation });
      return;
  }
}

/** Handles post-boot messages emitted by a running worker isolate. */
export function handleWorkerMessage(
  isolate: IWarmIsolate,
  msg: TWorkerMessage,
  notifyViolation: TNotifyViolation,
): void {
  switch (msg.type) {
    case 'cap-req':
      void handleCapabilityRpc(isolate, msg);
      return;
    case 'cap-cancel': {
      const reader = isolate.capStreamReaders.get(msg.capId);
      if (reader) {
        isolate.capStreamReaders.delete(msg.capId);
        void reader.cancel().catch(() => undefined);
      }
      return;
    }
    case 'ready':
    case 'boot-err':
      return;
    case 'req-err':
    case 'res-head':
    case 'res-chunk':
    case 'res-end':
    case 'res-err':
      handlePendingWorkerMessage(isolate, msg, notifyViolation);
      return;
  }
}

/** Marks an isolate dead, cancelling all active capability streams and failing inflight requests. */
export function failIsolateInflight(isolate: IWarmIsolate, reason: Error): void {
  for (const reader of isolate.capStreamReaders.values()) {
    void reader.cancel().catch(() => undefined);
  }
  isolate.capStreamReaders.clear();

  const inflight = [...isolate.pending.values()];
  isolate.pending.clear();
  for (const pending of inflight) {
    pending.clearWallTimer();
    pending.cleanupAbort();
    if (!pending.headSettled) {
      pending.headSettled = true;
      pending.rejectHead(reason);
    } else if (pending.streamController) {
      const ctrl = pending.streamController;
      pending.streamController = null;
      try {
        ctrl.error(reason);
      } catch {
        // safe: ignore already closed response stream controller.
      }
    }
  }
}
