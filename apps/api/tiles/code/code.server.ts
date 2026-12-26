// Publishing code through the platform — the actions behind `POST /v1/code/<target>/<action>`:
//   plan    JSON manifest of a build -> what a release would do there, and which files to send
//   push    tar: release.json + asked files -> the release, done and recorded
//   draft   tar: release.json + every file of a tile palette's build -> the palette's next draft
//   drafts  -> the drafts a tile palette keeps, newest first
import { AppError } from '@mosetta/core';
import { safeStoreKey } from '@mosetta/stores';
import { CodeIoSession, CodeIoRefused } from '@mosetta/server-action/server';
import { CODE_IO_BINDING, HostContextCodec, IDENTITY_HEADER, PUBLISH_TARGET_HEADER } from '@mosetta/server-action/core';
import type { ICallerFetch } from '@mosetta/server-action/core';
import {
  checkPaletteBuild,
  contentTypeOf,
  describedBuild,
  planRelease,
  pushedBuild,
  readManifest,
  release,
  RELEASE_MANIFEST,
  ReleaseRefused,
} from '@mosetta/build/release';
import { parseTar } from '@mosetta/tar';
import { paletteReleaseStores } from './retry';
import { DraftPoolManager, DraftRefused } from './drafts';
import type { IDraftBuild } from './drafts';

interface ITarget {
  readonly name: string;
  readonly requireClean: boolean;
  readonly tokenId: string | null;
  readonly palette: string | null;
}

interface IActionEnv {
  readonly [CODE_IO_BINDING]?: ICallerFetch | null;
}

const decoder = new TextDecoder();
const SYSTEM_PAGE_PALETTES = new Set(['@mosetta/platform', '@mosetta/docs', '@mosetta/landing', '@mosetta/assistant']);
const SYSTEM_PAGE_RELEASE_CONCURRENCY = 32;

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' },
});

const refused = (message: string, extra: Record<string, unknown> = {}): Response => (
  json(409, { ok: false, refused: message, ...extra })
);

const randomId = (): string => [...crypto.getRandomValues(new Uint8Array(6))]
  .map((b) => b.toString(16).padStart(2, '0'))
  .join('');

/** Handles `plan`, `push`, `draft`, and `drafts` actions against a host-granted CodeIo session. */
export class CodePublishController {
  static async handle(request: Request, env?: IActionEnv): Promise<Response> {
    const action = new URL(request.url).pathname.split('/').filter(Boolean).pop() ?? '';
    const target = CodePublishController.targetOf(request);
    if (!target) {
      return json(403, {
        ok: false,
        error: { code: 'NO_TARGET', message: 'only the platform\'s host calls this, naming the target' },
      });
    }
    const stores = CodePublishController.storesOf(env);
    if (!stores) {
      return json(500, {
        ok: false,
        error: { code: 'TARGET_NOT_GRANTED', message: `the host granted no stores for "${target.name}"` },
      });
    }
    const controller = new CodePublishController(target, stores);
    try {
      return await controller.dispatch(action, request);
    } catch (caught) {
      await stores.abandon().catch(() => undefined);
      const translated = controller.translateError(caught);
      if (translated) return translated;
      throw caught;
    }
  }

  private static targetOf(request: Request): ITarget | null {
    try {
      const value = JSON.parse(request.headers.get(PUBLISH_TARGET_HEADER) ?? '') as {
        name?: unknown;
        requireClean?: unknown;
        tokenId?: unknown;
        palette?: unknown;
      };
      if (typeof value?.name !== 'string' || !value.name) return null;
      return {
        name: value.name,
        requireClean: value.requireClean === true,
        tokenId: typeof value.tokenId === 'string' ? value.tokenId : null,
        palette: typeof value.palette === 'string' && value.palette ? value.palette : null,
      };
    } catch {
      // safe: absent or malformed host target header is treated as an unauthorized caller
      return null;
    }
  }

  private static storesOf(env: IActionEnv | undefined): CodeIoSession | null {
    const port = env?.[CODE_IO_BINDING];
    return port && typeof port.fetch === 'function' ? new CodeIoSession(port) : null;
  }

  private static checkedManifest(value: unknown, isRelease: boolean): ReturnType<typeof readManifest> {
    const manifest = readManifest(value);
    const files = manifest.files as Record<'public' | 'private', readonly { key: string }[]>;
    for (const side of ['public', 'private'] as const) {
      for (const file of files[side]) {
        try {
          safeStoreKey(file.key);
        } catch {
          throw new ReleaseRefused('push refused: invalid artifact path');
        }
        if (isRelease && /^(sources|drafts|releases)\//.test(file.key)) {
          throw new ReleaseRefused('push refused: reserved artifact path');
        }
      }
    }
    return manifest;
  }

  private static unpackTar(bytes: Uint8Array): { manifest: unknown; files: Map<string, Uint8Array> } {
    let manifest: unknown = null;
    const files = new Map<string, Uint8Array>();
    for (const entry of parseTar(bytes) as { name: string; data: Uint8Array }[]) {
      if (entry.name === RELEASE_MANIFEST) {
        manifest = JSON.parse(decoder.decode(entry.data));
      } else if (/^(public|private)\//.test(entry.name)) {
        files.set(entry.name, entry.data);
      } else {
        throw new ReleaseRefused(`push refused: ${entry.name} is neither the manifest nor a file of a side`);
      }
    }
    if (manifest === null) {
      throw new ReleaseRefused(`push refused: no ${RELEASE_MANIFEST} in the push`);
    }
    return { manifest, files };
  }

  constructor(
    private readonly target: ITarget,
    private readonly stores: CodeIoSession,
  ) {}

  private dispatch(action: string, request: Request): Promise<Response> {
    if (action === 'plan') return this.plan(request);
    if (action === 'push') return this.push(request);
    if (action === 'draft') return this.draft(request);
    if (action === 'drafts') return this.drafts();
    return Promise.resolve(json(404, {
      ok: false,
      error: { code: 'NO_SUCH_ACTION', message: `code has no action "${action}"` },
    }));
  }

  /** @action-case api.code.plan [auth,validation,happy,error,e2e] — Plan a code release from a build manifest and report needed files */
  private async plan(request: Request): Promise<Response> {
    const manifest = CodePublishController.checkedManifest(await request.json(), true);
    if (this.target.palette) checkPaletteBuild(manifest.catalogs, this.target.palette, manifest.files);
    const planned = await planRelease(this.stores, describedBuild(manifest));
    return json(200, { ok: true, target: this.target.name, ...planned });
  }

  /** @action-case api.code.push [auth,validation,happy,error,e2e] — Publish a tar build bundle as a recorded code release */
  private async push(request: Request): Promise<Response> {
    const { manifest: raw, files } = CodePublishController.unpackTar(new Uint8Array(await request.arrayBuffer()));
    const manifest = CodePublishController.checkedManifest(raw, true);
    if (this.target.palette) checkPaletteBuild(manifest.catalogs, this.target.palette, manifest.files);
    const provenance = manifest.provenance as { commit?: unknown; dirty?: unknown };
    if (this.target.requireClean && provenance.dirty !== false) {
      const reason = provenance.dirty === true ? 'not clean' : 'of no known commit';
      return refused(
        `push refused: "${this.target.name}" takes builds of a commit only — commit the changes (the build says its tree was ${reason}), build again and push`,
      );
    }
    const build = await pushedBuild(manifest, files);
    // Platform and system page bundles may contain many assets. Keep the per-object checks in parallel
    // within the existing request deadline.
    const concurrency = this.target.name === 'platform' || SYSTEM_PAGE_PALETTES.has(this.target.palette ?? '')
      ? SYSTEM_PAGE_RELEASE_CONCURRENCY
      : undefined;
    const stores = this.target.palette ? await paletteReleaseStores(this.stores, manifest) : this.stores;
    const result = await release(stores, build, { label: `the "${this.target.name}" target`, concurrency });
    const at = new Date().toISOString();
    const record = {
      id: `${at.replace(/[:.]/g, '-')}-${randomId()}`,
      at,
      target: this.target.name,
      by: HostContextCodec.parseCaller(request.headers.get(IDENTITY_HEADER)),
      tokenId: this.target.tokenId,
      provenance,
      ...result,
    };
    const traced = await this.stores.trace(record.id, record);
    await traced.arrayBuffer();
    await this.stores.finish();
    return json(200, { ok: true, release: record, traced: traced.ok });
  }

  /** @action-case api.code.draft [auth,validation,happy,error,e2e] — Publish a tile palette tar build into the draft pool */
  private async draft(request: Request): Promise<Response> {
    if (!this.target.palette) {
      return refused(`draft refused: "${this.target.name}" is no tile palette — a draft goes into a palette`);
    }
    const { manifest: raw, files } = CodePublishController.unpackTar(new Uint8Array(await request.arrayBuffer()));
    const manifest = CodePublishController.checkedManifest(raw, false);
    checkPaletteBuild(manifest.catalogs, this.target.palette, manifest.files);
    const build = await pushedBuild(manifest, files) as IDraftBuild;
    const manager = new DraftPoolManager(this.stores);
    const made = await manager.publish({
      brand: this.target.palette,
      build,
      record: {
        by: HostContextCodec.parseCaller(request.headers.get(IDENTITY_HEADER)),
        provenance: manifest.provenance as Record<string, unknown>,
      },
      contentTypeOf,
    });
    await this.stores.finish();
    return json(200, { ok: true, ...made });
  }

  /** @action-case api.code.drafts [auth,validation,happy,error,e2e] — List drafts kept for a tile palette newest first */
  private async drafts(): Promise<Response> {
    const drafts = this.target.palette ? await new DraftPoolManager(this.stores).list(this.target.palette) : [];
    return json(200, { ok: true, drafts });
  }

  private translateError(caught: unknown): Response | null {
    if (caught instanceof CodeIoRefused) {
      return json(caught.status, { ok: false, error: { code: caught.code, message: caught.message } });
    }
    if (caught instanceof ReleaseRefused) {
      return refused(caught.message, { conflicts: (caught as ReleaseRefused & { conflicts?: unknown }).conflicts ?? [] });
    }
    if (AppError.isAppError<DraftRefused>(caught, 'DRAFT_REFUSED') || caught instanceof DraftRefused) {
      return refused(caught.message);
    }
    return null;
  }
}

export default {
  fetch(request: Request, env?: IActionEnv): Promise<Response> {
    return CodePublishController.handle(request, env);
  },
};
