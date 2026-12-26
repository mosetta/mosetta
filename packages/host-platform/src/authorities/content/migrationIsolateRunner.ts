import type { IWorkerLoader } from '@mosetta/server/types';
import { boundedBody } from '../../host/hostHeaders';

/** Host-internal editor door for running pure `*.settings.ts` migrations inside an I/O-free isolate. */
export const SETTINGS_MIGRATE_PATH = '/__mosetta__/content/migrate';

const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
const MAX_CODE_BYTES = 512 * 1024;
const MAX_ITEMS = 500;
const MAX_ITEM_ID_LEN = 128;
const MAX_VERSION_LEN = 64;
const COMPAT_DATE = '2024-11-01';

/** One settings payload sent to the sandboxed migration isolate. */
export interface IMigrationBatchItem {
  readonly id: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly settings: Record<string, unknown>;
}

/** Per-item outcome returned by the sandboxed migration isolate. */
export type TMigrationBatchItemResult
  = | {
    readonly id: string;
    readonly ok: true;
    readonly settings: Record<string, unknown>;
    readonly appliedSteps: readonly string[];
  }
  | {
    readonly id: string;
    readonly ok: false;
    readonly failedStep: string;
    readonly message: string;
    readonly appliedSteps: readonly string[];
  };

const ISOLATE_RUNNER_SOURCE = `
import { migrations } from './migrations.mjs';

const SEMVER_RE = /^(\\d+)\\.(\\d+)\\.(\\d+)$/;
const parseSemver = (v) => {
  const m = SEMVER_RE.exec(String(v ?? ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const cmp = (a, b) => {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return String(a).localeCompare(String(b));
  return (pa[0] - pb[0]) || (pa[1] - pb[1]) || (pa[2] - pb[2]);
};
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v ?? {}));

function runOne(item) {
  const from = item.fromVersion;
  const to = item.toVersion;
  const steps = isObj(migrations) && parseSemver(from) && parseSemver(to) && cmp(from, to) < 0
    ? Object.keys(migrations).filter((s) => parseSemver(s) && cmp(s, from) > 0 && cmp(s, to) <= 0).sort(cmp)
    : [];
  let current = clone(item.settings);
  const appliedSteps = [];
  for (const step of steps) {
    const fn = migrations[step];
    if (typeof fn !== 'function') {
      return { id: item.id, ok: false, failedStep: step, message: 'migration step is not a function', appliedSteps };
    }
    try {
      const next = fn(clone(current));
      if (!isObj(next)) {
        return { id: item.id, ok: false, failedStep: step, message: 'migration step must return a plain object', appliedSteps };
      }
      current = clone(next);
      appliedSteps.push(step);
    } catch (err) {
      return { id: item.id, ok: false, failedStep: step, message: err instanceof Error ? err.message : String(err), appliedSteps };
    }
  }
  return { id: item.id, ok: true, settings: current, appliedSteps };
}

export default {
  async fetch(request) {
    const body = await request.json();
    const items = Array.isArray(body?.items) ? body.items : [];
    const results = items.map(runOne);
    return new Response(JSON.stringify({ ok: true, results }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  },
};
`;

async function hashCode(code: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
  return [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Executes a tile's bundled `component.migrations.mjs` inside a sandboxed, I/O-free isolate
 * (`globalOutbound: null`, `env: {}`) for a batch of node settings payloads.
 */
export async function runMigrationsInIsolate(
  loader: IWorkerLoader,
  migrationsCode: string,
  items: readonly IMigrationBatchItem[],
): Promise<readonly TMigrationBatchItemResult[]> {
  const key = `mosetta-settings-mig-${await hashCode(migrationsCode)}`;
  const stub = loader.get(key, () => ({
    compatibilityDate: COMPAT_DATE,
    mainModule: 'runner.mjs',
    modules: {
      'runner.mjs': ISOLATE_RUNNER_SOURCE,
      'migrations.mjs': migrationsCode,
    },
    env: {},
    globalOutbound: null,
  }));
  const res = await stub.getEntrypoint().fetch(new Request('https://migrate.internal/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items }),
  }));
  if (!res.ok) {
    await res.body?.cancel();
    return items.map((item) => ({
      id: item.id,
      ok: false,
      failedStep: 'isolate',
      message: `Migration isolate returned status ${res.status}`,
      appliedSteps: [],
    }));
  }
  const parsed = await res.json() as { readonly results?: readonly TMigrationBatchItemResult[] };
  return Array.isArray(parsed.results) ? [...(parsed.results as readonly TMigrationBatchItemResult[])] : [];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseMigrationItem(item: unknown): IMigrationBatchItem | null {
  if (!isPlainRecord(item) || !isPlainRecord(item.settings)) return null;
  if (typeof item.id !== 'string' || item.id.length > MAX_ITEM_ID_LEN) return null;
  if (typeof item.fromVersion !== 'string' || item.fromVersion.length > MAX_VERSION_LEN) return null;
  if (typeof item.toVersion !== 'string' || item.toVersion.length > MAX_VERSION_LEN) return null;
  return { id: item.id, fromVersion: item.fromVersion, toVersion: item.toVersion, settings: item.settings };
}

function parseMigrationRequestBody(raw: unknown): {
  readonly migrationsCode: string;
  readonly items: readonly IMigrationBatchItem[];
} | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.migrationsCode !== 'string' || !raw.migrationsCode.length || raw.migrationsCode.length > MAX_CODE_BYTES) {
    return null;
  }
  if (!Array.isArray(raw.items) || raw.items.length > MAX_ITEMS) return null;
  const items: IMigrationBatchItem[] = [];
  for (const rawItem of raw.items) {
    const parsed = parseMigrationItem(rawItem);
    if (!parsed) return null;
    items.push(parsed);
  }
  return { migrationsCode: raw.migrationsCode, items };
}

/** HTTP handler for `POST /__mosetta__/content/migrate` (authenticated editors with `content.edit` only). */
export async function handleSettingsMigrationRequest(
  request: Request,
  loader: IWorkerLoader | null,
): Promise<Response> {
  if (request.method !== 'POST') {
    return Response.json({ error: { code: 'METHOD' } }, { status: 405, headers: { 'cache-control': 'no-store' } });
  }
  if (!loader) {
    return Response.json({ error: { code: 'MIGRATION_RUNNER_UNAVAILABLE' } }, { status: 503, headers: { 'cache-control': 'no-store' } });
  }
  const declaredLen = Number(request.headers.get('content-length') ?? 0);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_REQUEST_BODY_BYTES) {
    return Response.json({ error: { code: 'TOO_LARGE' } }, { status: 413, headers: { 'cache-control': 'no-store' } });
  }
  const bytes = await boundedBody(request, MAX_REQUEST_BODY_BYTES);
  if (!bytes) {
    return Response.json({ error: { code: 'TOO_LARGE' } }, { status: 413, headers: { 'cache-control': 'no-store' } });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    // fallback: invalid JSON body returns 400
    return Response.json({ error: { code: 'INVALID_REQUEST' } }, { status: 400, headers: { 'cache-control': 'no-store' } });
  }
  const parsed = parseMigrationRequestBody(raw);
  if (!parsed) {
    return Response.json({ error: { code: 'INVALID_REQUEST' } }, { status: 400, headers: { 'cache-control': 'no-store' } });
  }
  try {
    const results = await runMigrationsInIsolate(loader, parsed.migrationsCode, parsed.items);
    return Response.json({ ok: true, results }, { status: 200, headers: { 'cache-control': 'no-store' } });
  } catch {
    // fallback: isolate execution failure surfaces cleanly as 500 without leaking host internals
    return Response.json({ ok: false, error: { code: 'MIGRATION_FAILED' } }, { status: 500, headers: { 'cache-control': 'no-store' } });
  }
}
