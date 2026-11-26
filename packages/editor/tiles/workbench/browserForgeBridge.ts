import { BrowserForgeClient, lockMatchesPackageJson } from '@mosetta/browser-forge';
import type { IBrowserForgeAssets, IForgeBuildArtifact } from '@mosetta/browser-forge';
import { writeTar } from '@mosetta/tar';

export const BROWSER_FORGE_TOOLS: readonly string[] = ['check_code', 'build_draft'];

export type TClientToolOutcome
  = | { readonly handled: true; readonly ok: boolean; readonly text: string }
    | { readonly handled: false; readonly reason: string };

interface IForgeSourcesReply {
  readonly snapshot?: number | null;
  readonly files?: Readonly<Record<string, string>>;
}

interface IForgeReleasedReply {
  readonly ok?: boolean;
  readonly brand?: string;
  readonly released?: readonly string[];
  readonly nextVersion?: string;
  readonly frameworkBundleKey?: string | null;
}

interface IForgeLockReply {
  readonly ok?: boolean;
  readonly fallback?: boolean;
  readonly reason?: string;
  readonly error?: string;
  readonly snapshot?: number;
  readonly lockYaml?: string;
}

interface IForgeDraftReply {
  readonly ok?: boolean;
  readonly refused?: string;
  readonly draft?: { readonly id?: string; readonly channel?: string; readonly revision?: number; readonly version?: string; readonly blocks?: unknown };
  readonly look?: string;
  readonly evicted?: readonly unknown[];
}

const FORGE_BASE = '/__mosetta__/forge';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function defaultForgeAssets(baseUrl: string): IBrowserForgeAssets {
  const base = `${baseUrl.replace(/\/+$/, '')}/assets`;
  return {
    workerUrl: `${base}/worker.bundle.mjs`,
    esbuildWasmUrl: `${base}/esbuild.wasm`,
    typescriptUrl: `${base}/typescript.esm.mjs`,
    tsLibsUrl: `${base}/ts-libs.tgz`,
  };
}

function configuredForgeAssets(): IBrowserForgeAssets | null {
  if (typeof window === 'undefined') return null;
  const globalAssets = (window as unknown as { __MOSETTA_FORGE_ASSETS__?: Partial<IBrowserForgeAssets> }).__MOSETTA_FORGE_ASSETS__;
  if (
    globalAssets
    && typeof globalAssets.workerUrl === 'string'
    && typeof globalAssets.esbuildWasmUrl === 'string'
    && typeof globalAssets.typescriptUrl === 'string'
    && typeof globalAssets.tsLibsUrl === 'string'
  ) {
    return {
      workerUrl: globalAssets.workerUrl,
      esbuildWasmUrl: globalAssets.esbuildWasmUrl,
      typescriptUrl: globalAssets.typescriptUrl,
      tsLibsUrl: globalAssets.tsLibsUrl,
    };
  }
  return null;
}

function withVersion(packageJson: string, version: string): string {
  const pkg = JSON.parse(packageJson) as Record<string, unknown>;
  return `${JSON.stringify({ ...pkg, version }, null, 2)}\n`;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
  let hex = '';
  for (let i = 0; i < hash.length; i++) hex += hash[i].toString(16).padStart(2, '0');
  return hex;
}

/** Builds the exact `pushBodyOf` tar format accepted by `POST /v1/code/palettes/<brand>/draft`. */
async function packDraftTar(
  files: readonly IForgeBuildArtifact[],
  meta: { readonly snapshot: number; readonly note?: string; readonly source?: string; readonly channel?: string },
): Promise<Uint8Array> {
  const sides = {
    public: [] as { key: string; size: number; sha256: string }[],
    private: [] as { key: string; size: number; sha256: string }[],
  };
  const catalogs: Record<'public' | 'private', unknown> = { public: [], private: [] };
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const included: { name: string; data: Uint8Array }[] = [];
  for (const { path, data } of sorted) {
    const side = path.startsWith('public/') ? 'public' : path.startsWith('private/') ? 'private' : null;
    if (!side) continue;
    const key = path.slice(side.length + 1);
    sides[side].push({ key, size: data.byteLength, sha256: await sha256Hex(data) });
    if (key === 'modules.json') catalogs[side] = JSON.parse(decoder.decode(data));
    included.push({ name: path, data });
  }
  const manifest = {
    catalogs,
    files: sides,
    provenance: {
      snapshot: meta.snapshot,
      built: 'browser',
      dirty: false,
      ...(meta.source ? { source: meta.source } : {}),
      ...(meta.channel ? { channel: meta.channel } : {}),
      ...(meta.note ? { note: meta.note } : {}),
    },
  };
  return writeTar([
    { name: 'release.json', data: encoder.encode(JSON.stringify(manifest)) },
    ...included,
  ]);
}

/**
 * Workbench bridge that executes hot `check_code` and `build_draft` calls inside `BrowserForgeClient`
 * over `/__mosetta__/forge/*`, gracefully returning `{ handled: false }` to trigger a transparent
 * server-container fallback whenever browser forge is unavailable or hits an unsupported lock.
 */
export class WorkbenchForgeBridge {
  private client: BrowserForgeClient | null = null;

  private assets: IBrowserForgeAssets | null;

  private probed: Promise<boolean> | null = null;

  private probeOk = false;

  constructor(private readonly baseUrl = FORGE_BASE, assets?: IBrowserForgeAssets | null) {
    this.assets = assets ?? configuredForgeAssets();
    if (this.assets !== null) this.probeOk = true;
  }

  get available(): boolean {
    return this.probeOk && this.assets !== null && BrowserForgeClient.isSupported();
  }

  /**
   * Checks once per session whether same-origin forge assets (`/__mosetta__/forge/assets/worker.bundle.mjs`)
   * are deployed on this site. When absent (404), silently disables browser forge so assistant turns
   * stay on the server container with zero errors.
   */
  probe(): Promise<boolean> {
    if (!BrowserForgeClient.isSupported()) return Promise.resolve(false);
    if (this.assets !== null && this.probeOk) return Promise.resolve(true);
    if (this.probed) return this.probed;
    const candidate = defaultForgeAssets(this.baseUrl);
    this.probed = fetch(candidate.workerUrl, { method: 'HEAD' })
      .then((res) => {
        if (res.ok) {
          this.assets = candidate;
          this.probeOk = true;
          return true;
        }
        return false;
      })
      .catch(() => false);
    return this.probed;
  }

  dispose(): void {
    this.client?.dispose();
    this.client = null;
  }

  async run(name: string, args: unknown): Promise<TClientToolOutcome> {
    if (!this.available || !BROWSER_FORGE_TOOLS.includes(name)) {
      return { handled: false, reason: 'browser forge unavailable' };
    }
    try {
      const [sourcesRes, releasedRes] = await Promise.all([
        fetch(`${this.baseUrl}/sources`, { headers: { accept: 'application/json' } }),
        fetch(`${this.baseUrl}/released`, { headers: { accept: 'application/json' } }),
      ]);
      if (!sourcesRes.ok || !releasedRes.ok) {
        return { handled: false, reason: `forge endpoints unavailable (${sourcesRes.status}/${releasedRes.status})` };
      }
      const sources = await sourcesRes.json() as IForgeSourcesReply;
      const released = await releasedRes.json() as IForgeReleasedReply;
      if (typeof sources.snapshot !== 'number' || !sources.files || !released.brand || !Array.isArray(released.released)) {
        return { handled: false, reason: 'palette has no snapshot yet' };
      }

      let snapshot = sources.snapshot;
      let files: Record<string, string> = { ...sources.files };
      const packageJson = files['package.json'];
      if (!packageJson) return { handled: false, reason: 'no package.json in snapshot' };

      // Ensure pnpm-lock.yaml matches package.json via lightweight JS lock endpoint
      if (!lockMatchesPackageJson(packageJson, files['pnpm-lock.yaml'])) {
        const lockRes = await fetch(`${this.baseUrl}/lock`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ snapshot }),
        });
        if (!lockRes.ok) return { handled: false, reason: `lock endpoint returned ${lockRes.status}` };
        const lockReply = await lockRes.json() as IForgeLockReply;
        if (!lockReply.ok) {
          if (lockReply.fallback) return { handled: false, reason: lockReply.reason ?? 'lock fallback requested' };
          return {
            handled: true,
            ok: false,
            text: JSON.stringify({ ok: false, stage: 'install', output: lockReply.error ?? 'lock resolution failed', times: {} }),
          };
        }
        if (typeof lockReply.snapshot === 'number') snapshot = lockReply.snapshot;
        if (typeof lockReply.lockYaml === 'string') files = { ...files, 'pnpm-lock.yaml': lockReply.lockYaml };
      }

      const frameworkBundleUrl = released.frameworkBundleKey
        ? `${this.baseUrl}/framework/${released.frameworkBundleKey}`
        : null;
      const client = this.ensureClient(frameworkBundleUrl);

      if (name === 'check_code') {
        const out = await client.checkPalette({ files, released: released.released, frameworkBundleUrl });
        if (!out.ok) {
          if (out.stage === 'lock') return { handled: false, reason: out.output };
          return {
            handled: true,
            ok: true,
            text: JSON.stringify({ ok: false, stage: out.stage ?? 'build', output: out.output, times: out.times }),
          };
        }
        return {
          handled: true,
          ok: true,
          text: JSON.stringify({ ok: true, snapshot, output: out.output, times: out.times, ms: out.times.totalMs, built: 'browser' }),
        };
      }

      // build_draft: build with nextVersion in memory and push the draft tar to /__mosetta__/forge/draft
      const version = released.nextVersion ?? '0.0.1';
      const draftFiles = { ...files, 'package.json': withVersion(packageJson, version) };
      const out = await client.buildDraft({ files: draftFiles, released: released.released, frameworkBundleUrl });
      if (!out.ok) {
        if (out.stage === 'lock') return { handled: false, reason: out.output };
        return {
          handled: true,
          ok: true,
          text: JSON.stringify({ ok: false, stage: out.stage ?? 'build', output: out.output, times: out.times }),
        };
      }

      const rawNote = args && typeof args === 'object' && typeof (args as { note?: unknown }).note === 'string'
        ? (args as { note: string }).note.trim().slice(0, 140)
        : undefined;
      const rawChannel = args && typeof args === 'object' && typeof (args as { channel?: unknown }).channel === 'string'
        ? (args as { channel: string }).channel.trim()
        : undefined;
      const tarBody = await packDraftTar(out.files ?? [], {
        snapshot,
        source: 'agent',
        channel: rawChannel || 'agent',
        ...(rawNote ? { note: rawNote } : {}),
      });
      const copy = new Uint8Array(tarBody.byteLength);
      copy.set(tarBody);
      const draftRes = await fetch(`${this.baseUrl}/draft`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-tar', accept: 'application/json' },
        body: copy,
      });
      if (!draftRes.ok) return { handled: false, reason: `draft upload returned ${draftRes.status}` };
      const answer = await draftRes.json() as IForgeDraftReply;
      if (typeof answer.draft?.id !== 'string' || !answer.draft.id) {
        return { handled: true, ok: true, text: JSON.stringify({ ok: false, ...(answer.refused ? { refused: answer.refused } : { answer }) }) };
      }
      const override = `${released.brand}:${answer.draft.id}`;
      return {
        handled: true,
        ok: true,
        text: JSON.stringify({
          ok: true,
          draft: answer.draft.id,
          channel: answer.draft.channel,
          revision: answer.draft.revision,
          version: answer.draft.version ?? version,
          blocks: answer.draft.blocks,
          override,
          ...(typeof answer.look === 'string' ? { look: answer.look } : {}),
          ...(Array.isArray(answer.evicted) && answer.evicted.length ? { evicted: answer.evicted } : {}),
          built: 'browser',
          ms: out.times.totalMs,
        }),
      };
    } catch (e) {
      return { handled: false, reason: String((e as Error)?.message ?? e) };
    }
  }

  private ensureClient(frameworkBundleUrl: string | null): BrowserForgeClient {
    if (!this.client) {
      this.client = new BrowserForgeClient({
        assets: this.assets!,
        tarballUrl: (pkgName, ver) => `${this.baseUrl}/npm/${encodeURIComponent(pkgName)}/${encodeURIComponent(ver)}.tgz`,
        frameworkBundleUrl,
      });
    }
    return this.client;
  }
}
