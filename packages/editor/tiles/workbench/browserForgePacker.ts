// Asset discovery, manifest hashing, and tar packing helpers for WorkbenchForgeBridge.
import type { IBrowserForgeAssets, IForgeBuildArtifact } from '@mosetta/browser-forge';
import { writeTar } from '@mosetta/tar';

export interface IDraftTarMeta {
  readonly snapshot: number;
  readonly note?: string;
  readonly source?: string;
  readonly channel?: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Resolves browser-forge asset URLs and packs draft build outputs into release tarballs. */
export class BrowserForgePacker {
  static defaultAssets(baseUrl: string): IBrowserForgeAssets {
    const base = `${baseUrl.replace(/\/+$/, '')}/assets`;
    return {
      workerUrl: `${base}/worker.bundle.mjs`,
      esbuildWasmUrl: `${base}/esbuild.wasm`,
      typescriptUrl: `${base}/typescript.esm.mjs`,
      tsLibsUrl: `${base}/ts-libs.tgz`,
    };
  }

  static configuredAssets(): IBrowserForgeAssets | null {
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

  static withVersion(packageJson: string, version: string): string {
    const pkg = JSON.parse(packageJson) as Record<string, unknown>;
    return `${JSON.stringify({ ...pkg, version }, null, 2)}\n`;
  }

  static extractDraftArgs(args: unknown): { readonly note?: string; readonly channel?: string } {
    if (!args || typeof args !== 'object') return {};
    const record = args as { note?: unknown; channel?: unknown };
    const note = typeof record.note === 'string' ? record.note.trim().slice(0, 140) : undefined;
    const channel = typeof record.channel === 'string' ? record.channel.trim() : undefined;
    return { ...(note ? { note } : {}), ...(channel ? { channel } : {}) };
  }

  /** Builds the exact `pushBodyOf` tar format accepted by `POST /v1/code/palettes/<brand>/draft`. */
  static async packDraftTar(files: readonly IForgeBuildArtifact[], meta: IDraftTarMeta): Promise<Uint8Array> {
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
      sides[side].push({ key, size: data.byteLength, sha256: await BrowserForgePacker.sha256Hex(data) });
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

  private static async sha256Hex(bytes: Uint8Array): Promise<string> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
    let hex = '';
    for (let i = 0; i < hash.length; i++) hex += hash[i].toString(16).padStart(2, '0');
    return hex;
  }
}
