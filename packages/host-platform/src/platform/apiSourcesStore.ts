import type { ISourceStore } from '../palettes/paletteSources';
import { bodyOf, failResponse } from './apiAuth';

export type TWritableSourceStore = ISourceStore & { finish(): Promise<void>; abandon(): Promise<void> };

const BAD_SOURCES_BODY_MESSAGE = 'JSON: {"base": <the snapshot read, null for none>, "write": {"<path>": "<text>"}, "remove": ["<path>"]}';

/** Validates `POST /v1/palettes/<brand>/sources` body before opening a mutable CodeIo session. */
export async function parseSourcesWriteBody(
  request: Request,
): Promise<{ readonly ok: true; readonly body: Record<string, unknown> } | { readonly ok: false; readonly response: Response }> {
  const body = await bodyOf(request);
  if (!body || !(body.base === null || Number.isInteger(body.base))) {
    return { ok: false, response: failResponse(400, 'BAD_REQUEST', BAD_SOURCES_BODY_MESSAGE) };
  }
  return { ok: true, body };
}

/** Guarantees a mutable source CodeIo session is abandoned on any early return or thrown exception. */
export async function runWithMutableSourceStore<T>(
  store: TWritableSourceStore,
  work: (tracked: TWritableSourceStore) => Promise<T>,
): Promise<T> {
  let settled = false;
  let failed = false;
  const tracked: TWritableSourceStore = {
    get: (key) => store.get(key),
    put: (key, body, meta) => store.put(key, body, meta),
    finish: async () => {
      settled = true;
      await store.finish();
    },
    abandon: async () => {
      settled = true;
      await store.abandon();
    },
  };
  try {
    return await work(tracked);
  } catch (caught) {
    failed = true;
    throw caught;
  } finally {
    if (!settled) {
      if (failed) {
        try {
          await store.abandon();
        } catch {
          // safe: preserve the primary exception if abandoning an unclosed source mutation fails
        }
      } else {
        await store.abandon();
      }
    }
  }
}
