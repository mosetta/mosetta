import { BrowserForgeClient, lockMatchesPackageJson } from '@mosetta/browser-forge';
import type { IBrowserForgeAssets } from '@mosetta/browser-forge';
import { Errors } from '@mosetta/core';
import { BrowserForgePacker } from './browserForgePacker';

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

interface IForgeInputs {
  readonly snapshot: number;
  readonly files: Record<string, string>;
  readonly packageJson: string;
  readonly brand: string;
  readonly released: readonly string[];
  readonly nextVersion: string;
  readonly frameworkBundleUrl: string | null;
}

const FORGE_BASE = '/__mosetta__/forge';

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
    this.assets = assets ?? BrowserForgePacker.configuredAssets();
    if (this.assets !== null) this.probeOk = true;
  }

  get available(): boolean {
    return this.probeOk && this.assets !== null && BrowserForgeClient.isSupported();
  }

  /**
   * Checks once per session whether same-origin forge assets (`/__mosetta__/forge/assets/worker.bundle.mjs`)
   * are deployed on this site. When absent (404), disables browser forge so turns stay on the server container.
   */
  probe(): Promise<boolean> {
    if (!BrowserForgeClient.isSupported()) return Promise.resolve(false);
    if (this.assets !== null && this.probeOk) return Promise.resolve(true);
    if (this.probed) return this.probed;
    const candidate = BrowserForgePacker.defaultAssets(this.baseUrl);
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
    // A browser lock refresh can advance the source head. Let the server check a pinned revision atomically.
    if (args && typeof args === 'object' && 'snapshot' in args) {
      return { handled: false, reason: 'snapshot-pinned builds require the project builder' };
    }
    try {
      const loaded = await this.loadInputs();
      if ('outcome' in loaded) return loaded.outcome;
      const synced = await this.syncLockfile(loaded.inputs);
      if ('outcome' in synced) return synced.outcome;
      const client = this.ensureClient(synced.inputs.frameworkBundleUrl);
      return name === 'check_code'
        ? await this.runCheck(client, synced.inputs)
        : await this.runBuildDraft(client, synced.inputs, args);
    } catch (error) {
      return { handled: false, reason: Errors.toError(error).message };
    }
  }

  private async loadInputs(): Promise<{ inputs: IForgeInputs } | { outcome: TClientToolOutcome }> {
    const [sourcesRes, releasedRes] = await Promise.all([
      fetch(`${this.baseUrl}/sources`, { headers: { accept: 'application/json' } }),
      fetch(`${this.baseUrl}/released`, { headers: { accept: 'application/json' } }),
    ]);
    if (!sourcesRes.ok || !releasedRes.ok) {
      return { outcome: { handled: false, reason: `forge endpoints unavailable (${sourcesRes.status}/${releasedRes.status})` } };
    }
    const sources = await sourcesRes.json() as IForgeSourcesReply;
    const released = await releasedRes.json() as IForgeReleasedReply;
    if (typeof sources.snapshot !== 'number' || !sources.files || !released.brand || !Array.isArray(released.released)) {
      return { outcome: { handled: false, reason: 'palette has no snapshot yet' } };
    }
    const files: Record<string, string> = { ...sources.files };
    const packageJson = files['package.json'];
    if (!packageJson) return { outcome: { handled: false, reason: 'no package.json in snapshot' } };
    return {
      inputs: {
        snapshot: sources.snapshot,
        files,
        packageJson,
        brand: released.brand,
        released: released.released,
        nextVersion: released.nextVersion ?? '0.0.1',
        frameworkBundleUrl: released.frameworkBundleKey ? `${this.baseUrl}/framework/${released.frameworkBundleKey}` : null,
      },
    };
  }

  private async syncLockfile(inputs: IForgeInputs): Promise<{ inputs: IForgeInputs } | { outcome: TClientToolOutcome }> {
    if (lockMatchesPackageJson(inputs.packageJson, inputs.files['pnpm-lock.yaml'])) return { inputs };
    const lockRes = await fetch(`${this.baseUrl}/lock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ snapshot: inputs.snapshot }),
    });
    if (!lockRes.ok) return { outcome: { handled: false, reason: `lock endpoint returned ${lockRes.status}` } };
    const reply = await lockRes.json() as IForgeLockReply;
    if (!reply.ok) {
      if (reply.fallback) return { outcome: { handled: false, reason: reply.reason ?? 'lock fallback requested' } };
      return {
        outcome: {
          handled: true,
          ok: false,
          text: JSON.stringify({ ok: false, stage: 'install', output: reply.error ?? 'lock resolution failed', times: {} }),
        },
      };
    }
    return {
      inputs: {
        ...inputs,
        snapshot: typeof reply.snapshot === 'number' ? reply.snapshot : inputs.snapshot,
        files: typeof reply.lockYaml === 'string' ? { ...inputs.files, 'pnpm-lock.yaml': reply.lockYaml } : inputs.files,
      },
    };
  }

  private async runCheck(client: BrowserForgeClient, inputs: IForgeInputs): Promise<TClientToolOutcome> {
    const out = await client.checkPalette({ files: inputs.files, released: inputs.released, frameworkBundleUrl: inputs.frameworkBundleUrl });
    if (!out.ok) {
      if (out.stage === 'lock') return { handled: false, reason: out.output };
      return { handled: true, ok: true, text: JSON.stringify({ ok: false, stage: out.stage ?? 'build', output: out.output, times: out.times }) };
    }
    return {
      handled: true,
      ok: true,
      text: JSON.stringify({ ok: true, snapshot: inputs.snapshot, output: out.output, times: out.times, ms: out.times.totalMs, built: 'browser' }),
    };
  }

  private async runBuildDraft(client: BrowserForgeClient, inputs: IForgeInputs, args: unknown): Promise<TClientToolOutcome> {
    const draftFiles = { ...inputs.files, 'package.json': BrowserForgePacker.withVersion(inputs.packageJson, inputs.nextVersion) };
    const out = await client.buildDraft({ files: draftFiles, released: inputs.released, frameworkBundleUrl: inputs.frameworkBundleUrl });
    if (!out.ok) {
      if (out.stage === 'lock') return { handled: false, reason: out.output };
      return { handled: true, ok: true, text: JSON.stringify({ ok: false, stage: out.stage ?? 'build', output: out.output, times: out.times }) };
    }
    const { note, channel } = BrowserForgePacker.extractDraftArgs(args);
    const tarBody = await BrowserForgePacker.packDraftTar(out.files ?? [], {
      snapshot: inputs.snapshot,
      source: 'agent',
      channel: channel || 'agent',
      ...(note ? { note } : {}),
    });
    return this.uploadDraft(tarBody, inputs, out.times.totalMs);
  }

  private async uploadDraft(tarBody: Uint8Array, inputs: IForgeInputs, totalMs: number): Promise<TClientToolOutcome> {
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
    return {
      handled: true,
      ok: true,
      text: JSON.stringify({
        ok: true,
        draft: answer.draft.id,
        channel: answer.draft.channel,
        revision: answer.draft.revision,
        version: answer.draft.version ?? inputs.nextVersion,
        blocks: answer.draft.blocks,
        override: `${inputs.brand}:${answer.draft.id}`,
        ...(typeof answer.look === 'string' ? { look: answer.look } : {}),
        ...(Array.isArray(answer.evicted) && answer.evicted.length ? { evicted: answer.evicted } : {}),
        built: 'browser',
        ms: totalMs,
      }),
    };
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
