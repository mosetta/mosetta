import { ForgeBuildError } from './errors';

/**
 * Null-origin sandboxed evaluator for untrusted palette code (`describeSettings` and server-side
 * `offersOf`). Runs bundled ESM inside a hidden `<iframe sandbox="allow-scripts">` (NO
 * `allow-same-origin` — so cookies, localStorage, IndexedDB, Cache API, and workbench origin are
 * completely unreachable), wired directly to the forge Web Worker over a `MessageChannel`.
 */

export interface IEvalRequest {
  readonly id: number;
  readonly kind: 'exports' | 'describeSettings' | 'describeServer';
  readonly jsCode: string;
}

export interface IEvalResponse {
  readonly id: number;
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
}

export interface ISandboxEvaluator {
  /** Port transferred directly into the forge Web Worker so it can evaluate without main-thread hops. */
  readonly workerPort: MessagePort;
  dispose(): void;
}

const SANDBOX_SRCDOC = `<!doctype html>
<html><head><meta charset="utf-8"></head><body><script type="module">
let port = null;

function cloneSafe(value) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return value;
  if (Array.isArray(value)) return value.map(cloneSafe);
  if (t === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'function' || typeof v === 'symbol') continue;
      out[k] = cloneSafe(v);
    }
    return out;
  }
  return undefined;
}

async function runModule(jsCode, kind) {
  const url = URL.createObjectURL(new Blob([jsCode], { type: 'text/javascript' }));
  try {
    const mod = await import(url);
    if (kind === 'describeSettings') {
      if (!mod?.settings || typeof mod.settingsJsonSchema !== 'function') return null;
      return cloneSafe(mod.settingsJsonSchema(mod.settings));
    }
    if (kind === 'describeServer') {
      const fetchOf = mod?.default?.fetch;
      if (typeof fetchOf !== 'function') return null;
      const res = await fetchOf(new Request('https://build.invalid/api/server-action/describe/describe', {
        method: 'POST',
        headers: { 'x-mosetta-describe': '1' },
      }));
      if (!res.ok) return null;
      return await res.json();
    }
    const out = {};
    for (const [k, v] of Object.entries(mod)) {
      if (typeof v === 'function') continue;
      out[k] = cloneSafe(v);
    }
    return out;
  } finally {
    URL.revokeObjectURL(url);
  }
}

window.addEventListener('message', (event) => {
  if (event.data?.type !== 'mosetta-sandbox-init' || !event.ports?.[0]) return;
  port = event.ports[0];
  port.onmessage = async (msg) => {
    const { id, kind, jsCode } = msg.data || {};
    try {
      const value = await runModule(jsCode, kind);
      port.postMessage({ id, ok: true, value });
    } catch (err) {
      port.postMessage({ id, ok: false, error: String(err?.stack ?? err?.message ?? err) });
    }
  };
  port.postMessage({ type: 'mosetta-sandbox-ready' });
});
</script></body></html>`;

/**
 * Generates the self-contained `srcdoc` HTML for the null-origin sandboxed iframe.
 * Accepts a single `MessagePort` transferred via `window.onmessage` with `{ type: 'mosetta-sandbox-init' }`,
 * then handles `exports` (settings schema modules) and `describeServer` (`x-mosetta-describe: 1`).
 */
export function buildSandboxSrcdoc(): string {
  return SANDBOX_SRCDOC;
}

/**
 * Creates the hidden null-origin `<iframe sandbox="allow-scripts">` in the browser DOM and returns
 * a `MessagePort` ready to be transferred into the forge Web Worker.
 */
export async function createDomSandboxEvaluator(doc: Document = document, timeoutMs = 10_000): Promise<ISandboxEvaluator> {
  const iframe = doc.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.style.display = 'none';
  iframe.srcdoc = SANDBOX_SRCDOC;

  const channel = new MessageChannel();

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ForgeBuildError('sandbox evaluator timed out on startup', {
      retryable: true,
      details: { timeoutMs },
    })), timeoutMs);
    const onLoad = (): void => {
      const target = iframe.contentWindow;
      if (!target) {
        clearTimeout(timer);
        reject(new ForgeBuildError('sandbox iframe has no contentWindow'));
        return;
      }
      channel.port1.onmessage = (ev: MessageEvent) => {
        const data = ev.data as { type?: string } | null;
        if (data?.type === 'mosetta-sandbox-ready') {
          clearTimeout(timer);
          channel.port1.onmessage = null;
          resolve();
        }
      };
      target.postMessage({ type: 'mosetta-sandbox-init' }, '*', [channel.port2]);
    };
    iframe.addEventListener('load', onLoad, { once: true });
    doc.body.appendChild(iframe);
  });

  return {
    workerPort: channel.port1,
    dispose() {
      channel.port1.close();
      iframe.remove();
    },
  };
}

/**
 * Creates a `@mosetta/build`-compatible `evaluate(jsCode)` function inside the Web Worker backed
 * by a `MessagePort` connected to the null-origin sandboxed iframe.
 */
export function createPortEvaluate(port: MessagePort, timeoutMs = 10_000): (jsCode: string) => Promise<Record<string, unknown>> {
  let seq = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();

  port.onmessage = (ev: MessageEvent) => {
    const msg = ev.data as IEvalResponse | null;
    if (!msg || typeof msg.id !== 'number') return;
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.ok) waiter.resolve(msg.value);
    else waiter.reject(new ForgeBuildError(msg.error ?? 'sandbox evaluate failed'));
  };

  const ask = (kind: IEvalRequest['kind'], jsCode: string): Promise<unknown> => new Promise((resolve, reject) => {
    const id = seq++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new ForgeBuildError(`sandbox evaluate (${kind}) timed out after ${timeoutMs}ms`, {
        retryable: true,
        details: { kind, timeoutMs },
      }));
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });
    port.postMessage({ id, kind, jsCode } satisfies IEvalRequest);
  });

  return async (jsCode: string): Promise<Record<string, unknown>> => {
    if (jsCode.includes('settingsJsonSchema')) {
      const schema = await ask('describeSettings', jsCode);
      return schema ? { settings: schema, settingsJsonSchema: (s: unknown) => s } : {};
    }
    if (jsCode.includes('x-mosetta-describe')) {
      const described = await ask('describeServer', jsCode);
      if (!described) return {};
      return {
        default: {
          fetch: () => Promise.resolve(new Response(JSON.stringify(described), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })),
        },
      };
    }
    const exportsObj = await ask('exports', jsCode);
    return (exportsObj && typeof exportsObj === 'object' ? exportsObj : {}) as Record<string, unknown>;
  };
}
