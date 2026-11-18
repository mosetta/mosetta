// PUBLISHING CODE through the platform — the actions behind `POST /v1/code/<target>/<action>`:
//
//   plan    JSON manifest of a build → what a release would do there, and which files to send
//   push    tar: release.json (the manifest) + the files asked for → the release, done and recorded
//   draft   tar: release.json + every file of a tile palette's build → the palette's next draft (drafts.ts)
//   drafts  → the drafts a tile palette keeps, newest first
//
// The host decided before this code runs who calls and that they may publish into the target: it
// says both in headers it alone sets. The target's stores arrive as capabilities granted to actions
// only — named `<target>:public-code` / `<target>:private-code`; their keys stay with the host.
// The rules are the ones every publisher runs (@mosetta/build/release): a released version never
// changes, the catalogs grow, a catalog is written over exactly the copy the plan was made from, a
// fresh module's bytes are the ones its catalog entry vouches for. A project's TILE PALETTE (the
// host says so, naming its brand) takes a build of that brand alone, every tile with its integrity.
import { safeStoreKey } from '@mosetta/stores';
import { CodeIoSession, CodeIoRefused } from '@mosetta/server-action/server';
import { CODE_IO_BINDING } from '@mosetta/server-action/core';
import type { ICallerFetch } from '@mosetta/server-action/core';
import { IDENTITY_HEADER, parseCaller, PUBLISH_TARGET_HEADER } from '@mosetta/server-action/core';
import { checkPaletteBuild, contentTypeOf, describedBuild, planRelease, pushedBuild, readManifest, release, RELEASE_MANIFEST, ReleaseRefused } from '@mosetta/build/release';
import { addDraft, DraftRefused, draftsOf } from './drafts';
import { parseTar } from '@mosetta/tar';

interface ITarget {
  readonly name: string;
  readonly requireClean: boolean;
  readonly tokenId: string | null;
  /** the brand of the tile palette the target is — absent for the platform's own targets */
  readonly palette: string | null;
}

interface IActionEnv {
  readonly [CODE_IO_BINDING]?: ICallerFetch | null;
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' },
});

const refused = (message: string, extra: Record<string, unknown> = {}): Response => json(409, { ok: false, refused: message, ...extra });

/** the host's word on where to publish — null when the request did not come through the host */
function targetOf(request: Request): ITarget | null {
  try {
    const value = JSON.parse(request.headers.get(PUBLISH_TARGET_HEADER) ?? '') as { name?: unknown; requireClean?: unknown; tokenId?: unknown; palette?: unknown };
    if (typeof value?.name !== 'string' || !value.name) return null;
    return {
      name: value.name,
      requireClean: value.requireClean === true,
      tokenId: typeof value.tokenId === 'string' ? value.tokenId : null,
      palette: typeof value.palette === 'string' && value.palette ? value.palette : null,
    };
  } catch {
    return null;
  }
}

/** A private invocation port is the only authority; provider metadata is never a fallback. */
function storesOf(env: IActionEnv | undefined, _target: string): CodeIoSession | null {
  const port = env?.[CODE_IO_BINDING];
  return port && typeof port.fetch === 'function' ? new CodeIoSession(port) : null;
}

function checkedManifest(value: unknown, release: boolean): ReturnType<typeof readManifest> {
  const manifest = readManifest(value);
  const files = manifest.files as Record<'public' | 'private', readonly { key: string }[]>;
  for (const side of ['public', 'private'] as const) for (const file of files[side]) {
    try {
      safeStoreKey(file.key);
    } catch {
      throw new ReleaseRefused('push refused: invalid artifact path');
    }
    if (release && /^(sources|drafts|releases)\//.test(file.key)) throw new ReleaseRefused('push refused: reserved artifact path');
  }
  return manifest;
}

const decoder = new TextDecoder();

/** the files a push brought, by `<side>/<key>`; its manifest apart */
function unpacked(bytes: Uint8Array): { manifest: unknown; files: Map<string, Uint8Array> } {
  let manifest: unknown = null;
  const files = new Map<string, Uint8Array>();
  for (const entry of parseTar(bytes) as { name: string; data: Uint8Array }[]) {
    if (entry.name === RELEASE_MANIFEST) manifest = JSON.parse(decoder.decode(entry.data));
    else if (/^(public|private)\//.test(entry.name)) files.set(entry.name, entry.data);
    else throw new ReleaseRefused(`push refused: ${entry.name} is neither the manifest nor a file of a side`);
  }
  if (manifest === null) throw new ReleaseRefused(`push refused: no ${RELEASE_MANIFEST} in the push`);
  return { manifest, files };
}

const randomId = (): string => [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('');

async function plan(request: Request, target: ITarget, stores: NonNullable<ReturnType<typeof storesOf>>): Promise<Response> {
  const manifest = checkedManifest(await request.json(), true);
  if (target.palette) checkPaletteBuild(manifest.catalogs, target.palette);
  const planned = await planRelease(stores, describedBuild(manifest));
  return json(200, { ok: true, target: target.name, ...planned });
}

async function push(request: Request, target: ITarget, stores: NonNullable<ReturnType<typeof storesOf>>): Promise<Response> {
  const { manifest: raw, files } = unpacked(new Uint8Array(await request.arrayBuffer()));
  const manifest = checkedManifest(raw, true);
  if (target.palette) checkPaletteBuild(manifest.catalogs, target.palette);
  const provenance = manifest.provenance as { commit?: unknown; dirty?: unknown };
  if (target.requireClean && provenance.dirty !== false) {
    return refused(`push refused: "${target.name}" takes builds of a commit only — commit the changes (the build says its tree was ${provenance.dirty === true ? 'not clean' : 'of no known commit'}), build again and push`);
  }
  const build = await pushedBuild(manifest, files);
  const result = await release(stores, build, { label: `the "${target.name}" target` });
  // the release's trace, beside the catalogs it changed — written once, never over another
  const at = new Date().toISOString();
  const record = {
    id: `${at.replace(/[:.]/g, '-')}-${randomId()}`,
    at,
    target: target.name,
    by: parseCaller(request.headers.get(IDENTITY_HEADER)),
    tokenId: target.tokenId,
    provenance,
    ...result,
  };
  const traced = await stores.trace(record.id, record);
  await traced.arrayBuffer();
  await stores.finish();
  return json(200, { ok: true, release: record, traced: traced.ok });
}

async function draft(request: Request, target: ITarget, stores: NonNullable<ReturnType<typeof storesOf>>): Promise<Response> {
  if (!target.palette) return refused(`draft refused: "${target.name}" is no tile palette — a draft goes into a palette`);
  const { manifest: raw, files } = unpacked(new Uint8Array(await request.arrayBuffer()));
  const manifest = checkedManifest(raw, false);
  checkPaletteBuild(manifest.catalogs, target.palette);
  // a draft is the WHOLE build — every file of it, not what a release would still need
  const build = await pushedBuild(manifest, files) as Parameters<typeof addDraft>[2];
  const made = await addDraft(stores, target.palette, build, { by: parseCaller(request.headers.get(IDENTITY_HEADER)), provenance: manifest.provenance as Record<string, unknown> }, { contentTypeOf });
  await stores.finish();
  return json(200, { ok: true, ...made });
}

export default {
  async fetch(request: Request, env?: IActionEnv): Promise<Response> {
    const action = new URL(request.url).pathname.split('/').filter(Boolean).pop() ?? '';
    const target = targetOf(request);
    if (!target) return json(403, { ok: false, error: { code: 'NO_TARGET', message: 'only the platform\'s host calls this, naming the target' } });
    const stores = storesOf(env, target.name);
    if (!stores) return json(500, { ok: false, error: { code: 'TARGET_NOT_GRANTED', message: `the host granted no stores for "${target.name}"` } });
    try {
      if (action === 'plan') return await plan(request, target, stores);
      if (action === 'push') return await push(request, target, stores);
      if (action === 'draft') return await draft(request, target, stores);
      if (action === 'drafts') return json(200, { ok: true, drafts: target.palette ? await draftsOf(stores.private) : [] });
      return json(404, { ok: false, error: { code: 'NO_SUCH_ACTION', message: `code has no action "${action}"` } });
    } catch (e) {
      await stores.abandon().catch(() => undefined);
      if (e instanceof CodeIoRefused) {
        return json(e.status, { ok: false, error: { code: e.code, message: e.message } });
      }
      if (e instanceof ReleaseRefused) return refused(e.message, { conflicts: (e as ReleaseRefused & { conflicts?: unknown }).conflicts ?? [] });
      if (e instanceof DraftRefused) return refused(e.message);
      throw e;
    }
  },
};
