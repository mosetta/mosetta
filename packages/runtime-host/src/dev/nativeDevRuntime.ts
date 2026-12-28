import crypto from 'node:crypto';
import { createRuntime } from '../runner/runtimeProcess';
import type { IRuntimeHostHandle, IRuntimeHostOptions, TRuntimeContextPolicy } from '../types/runtimeTypes';

export type TDevFileMap
  = | ReadonlyMap<string, string | Uint8Array>
    | Readonly<Record<string, string | Uint8Array>>;

export interface INativeDevBuildStatus {
  readonly ok: boolean;
  readonly buildError?: string | null;
  readonly typescriptError?: string | null;
  readonly revision: number;
}

export interface INativeDevSyncResult {
  readonly uploaded: number;
  readonly unchanged: number;
  readonly version: number;
  readonly deployMs: number;
}

export interface INativeDevRuntimeOptions extends IRuntimeHostOptions {
  readonly projectId?: string;
  readonly contextPolicy?: TRuntimeContextPolicy;
  readonly runtimeHandle?: IRuntimeHostHandle;
}

export interface INativeDevRuntimeHandle extends AsyncDisposable {
  readonly origin: string;
  readonly port: number;
  readonly internalUrl: string;
  readonly pid: number;
  readonly runtime: IRuntimeHostHandle;
  syncBuild(files: TDevFileMap, status?: Partial<INativeDevBuildStatus>): Promise<INativeDevSyncResult>;
  reportStatus(status: Partial<INativeDevBuildStatus>): Promise<void>;
  close(): Promise<void>;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

function contentTypeFor(filePath: string): string {
  const dot = filePath.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  return MIME_TYPES[filePath.slice(dot).toLowerCase()] ?? 'application/octet-stream';
}

function normalizeEntries(files: TDevFileMap): readonly [string, Uint8Array][] {
  const encoder = new TextEncoder();
  const entries: [string, string | Uint8Array][] = files instanceof Map
    ? [...(files as ReadonlyMap<string, string | Uint8Array>).entries()]
    : Object.entries(files as Readonly<Record<string, string | Uint8Array>>);
  return entries.map(([rawKey, val]) => {
    const key = rawKey.replaceAll('\\', '/').replace(/^\/+/, '');
    const bytes = typeof val === 'string' ? encoder.encode(val) : val;
    return [key, bytes];
  });
}

function buildDevWorkerSource(
  projectId: string,
  fileKeys: readonly string[],
  status: INativeDevBuildStatus,
): string {
  const metaJson = JSON.stringify({ projectId, fileKeys, status });
  return [
    `const DEV_META = ${metaJson};`,
    'function escapeHtml(text) {',
    '  return String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");',
    '}',
    'function renderIndexHtml() {',
    '  const items = DEV_META.fileKeys.map((k) => "<li><a href=\\"/" + escapeHtml(k) + "\\">" + escapeHtml(k) + "</a></li>").join("");',
    '  const errBox = DEV_META.status.buildError',
    '    ? "<pre data-mosetta-error=\\"build\\">" + escapeHtml(DEV_META.status.buildError) + "</pre>"',
    '    : "";',
    '  return "<!doctype html><html><head><meta charset=\\"utf-8\\"><title>mosetta dev (native)</title></head>"',
    '    + "<body data-runtime=\\"native\\" data-revision=\\"" + String(DEV_META.status.revision) + "\\"><h1>mosetta dev (native)</h1>" + errBox + "<ul>" + items + "</ul></body></html>";',
    '}',
    'export default {',
    '  async fetch(request, env) {',
    '    const url = new URL(request.url);',
    '    if (url.pathname === "/__mosetta_ping__") return new Response(null, { status: 204 });',
    '    if (url.pathname === "/__mosetta_dev_status__") {',
    '      return Response.json({ runtime: "native", ...DEV_META });',
    '    }',
    '    const prefix = "dev/" + DEV_META.projectId + "/";',
    '    const key = url.pathname.replace(/^\\/+/, "");',
    '    if (key) {',
    '      const obj = await env.STORE.get(prefix + key, "code");',
    '      if (obj && obj.found) {',
    '        return new Response(obj.body ?? "", {',
    '          status: 200,',
    '          headers: {',
    '            "content-type": obj.contentType || "application/octet-stream",',
    '            "cache-control": "no-store",',
    '            "x-mosetta-dev-revision": String(DEV_META.status.revision),',
    '          },',
    '        });',
    '      }',
    '    }',
    '    if (url.pathname === "/" || url.pathname === "/index.html") {',
    '      const custom = await env.STORE.get(prefix + "index.html", "code");',
    '      if (custom && custom.found) {',
    '        return new Response(custom.body ?? "", {',
    '          status: 200,',
    '          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-mosetta-dev-revision": String(DEV_META.status.revision) },',
    '        });',
    '      }',
    '      return new Response(renderIndexHtml(), {',
    '        status: DEV_META.status.ok ? 200 : 500,',
    '        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-mosetta-dev-revision": String(DEV_META.status.revision) },',
    '      });',
    '    }',
    '    return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });',
    '  },',
    '};',
  ].join('\n');
}

class NativeDevSyncCoordinator {
  private readonly uploadedHashes = new Map<string, string>();

  private currentFileKeys: string[] = [];

  private currentStatus: INativeDevBuildStatus = {
    ok: true,
    buildError: null,
    typescriptError: null,
    revision: 0,
  };

  constructor(
    private readonly runtime: IRuntimeHostHandle,
    private readonly projectId: string,
    private readonly contextPolicy?: TRuntimeContextPolicy,
  ) {}

  async deployCurrent(): Promise<{ readonly version: number; readonly deployMs: number }> {
    const t0 = performance.now();
    const source = buildDevWorkerSource(this.projectId, this.currentFileKeys, this.currentStatus);
    const res = await this.runtime.deployModule({
      tenantKey: `prj:${this.projectId}:main`,
      contextPolicy: this.contextPolicy,
      entry: 'index.mjs',
      modules: { 'index.mjs': source },
    });
    return { version: res.version, deployMs: Math.round((performance.now() - t0) * 100) / 100 };
  }

  async syncBuild(
    files: TDevFileMap,
    status?: Partial<INativeDevBuildStatus>,
  ): Promise<INativeDevSyncResult> {
    const normalized = normalizeEntries(files);
    let uploaded = 0;
    let unchanged = 0;
    const writes: Promise<unknown>[] = [];

    for (const [key, bytes] of normalized) {
      const digest = crypto.createHash('sha256').update(bytes).digest('hex');
      if (this.uploadedHashes.get(key) === digest) {
        unchanged += 1;
        continue;
      }
      this.uploadedHashes.set(key, digest);
      uploaded += 1;
      writes.push(this.runtime.putObject({
        bucket: 'code',
        key: `dev/${this.projectId}/${key}`,
        bodyBase64: Buffer.from(bytes).toString('base64'),
        contentType: contentTypeFor(key),
        cacheControl: 'no-store',
      }));
    }

    await Promise.all(writes);
    this.currentFileKeys = normalized.map(([k]) => k).sort();
    this.currentStatus = {
      ...this.currentStatus,
      ...status,
      ok: status?.ok ?? !status?.buildError,
      revision: this.currentStatus.revision + 1,
    };
    const deployed = await this.deployCurrent();
    return { uploaded, unchanged, version: deployed.version, deployMs: deployed.deployMs };
  }

  async reportStatus(status: Partial<INativeDevBuildStatus>): Promise<void> {
    this.currentStatus = {
      ...this.currentStatus,
      ...status,
      ok: status.ok ?? (!status.buildError && !status.typescriptError),
    };
    await this.deployCurrent();
  }
}

/**
 * Starts `mosetta-rt` as the local development runtime for `mosetta dev --runtime native`.
 * Node acts strictly as the esbuild watcher + Control Plane; browsers hit `origin` directly
 * on `mosetta-rt` with zero data-plane traffic proxied through Node.js.
 */
export async function startNativeDevRuntime(
  options: INativeDevRuntimeOptions = {},
): Promise<INativeDevRuntimeHandle> {
  const projectId = options.projectId ?? 'dev';
  const ownsRuntime = !options.runtimeHandle;
  const runtime = options.runtimeHandle ?? await createRuntime({
    ...options,
    port: options.port ?? 0,
    internalPort: options.internalPort ?? 0,
    disableRateLimit: true,
    disableEdgeCache: true,
  });

  try {
    await Promise.all([
      runtime.registerRoute({ host: '*', target: { kind: 'project', projectId } }),
      runtime.registerRoute({ host: '127.0.0.1', target: { kind: 'project', projectId } }),
      runtime.registerRoute({ host: 'localhost', target: { kind: 'project', projectId } }),
    ]);

    const parsedUrl = new URL(runtime.url);
    const port = Number(parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80));
    const coordinator = new NativeDevSyncCoordinator(runtime, projectId, options.contextPolicy);
    const close = async (): Promise<void> => {
      if (ownsRuntime) await runtime.close();
    };

    return {
      origin: runtime.url,
      port,
      internalUrl: runtime.internalUrl,
      pid: runtime.pid,
      runtime,
      syncBuild: (files, status) => coordinator.syncBuild(files, status),
      reportStatus: (status) => coordinator.reportStatus(status),
      close,
      [Symbol.asyncDispose]: close,
    };
  } catch (error) {
    if (ownsRuntime) await runtime.close();
    throw error;
  }
}
