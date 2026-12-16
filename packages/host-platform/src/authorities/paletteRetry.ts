import { parseReleaseArtifactBinding, putAll, releaseArtifactBindingKey, releaseArtifactHash, RELEASE_SIDES, releaseManifestOfBinding } from '@mosetta/build/release-artifacts';
import { parseTar } from '@mosetta/tar';
import { failResponse, jsonResponse } from '../platform/apiAuth';
import type { IPublishTarget } from '../platform/apiConfig';
import { PROJECT_IO_SQL_NOW } from '@mosetta/tenancy';
import { pendingBuildHash, reconcileCatalogue } from './catalogueRecovery';
import type { IRootCodeIoConfig } from './codeIoRuntime';

interface IFile { key: string; sha256: string }
interface IManifest {
  catalogs: { public: unknown[]; private: unknown[] };
  files: { public: IFile[]; private: IFile[] };
  provenance?: { dirty?: boolean };
}

interface IRetry {
  projectId: string;
  target: IPublishTarget;
  action: 'plan' | 'push';
  request: Request;
  authorize: () => Promise<void>;
}

function manifestOf(value: unknown): IManifest | null {
  const manifest = value as IManifest;
  return RELEASE_SIDES.every((side) => Array.isArray(manifest?.catalogs?.[side]) && Array.isArray(manifest?.files?.[side])
    && manifest.files[side].every((file) => typeof file?.key === 'string' && /^[a-f0-9]{64}$/.test(file.sha256))) ? manifest : null;
}

function unpack(bytes: Uint8Array) {
  const files = new Map<string, Uint8Array>();
  for (const { name, data } of parseTar(bytes)) {
    if (files.has(name)) return null;
    files.set(name, data);
  }
  const descriptor = files.get('release.json');
  if (!descriptor) return null;
  files.delete('release.json');
  try {
    const manifest = manifestOf(JSON.parse(new TextDecoder().decode(descriptor)));
    return manifest ? { manifest, files } : null;
  } catch {
    // safe: Invalid descriptors cannot serve as retry evidence.
    return null;
  }
}

type TStores = Record<'public' | 'private', { get(key: string): Promise<Response> }>;

async function checkBoundFiles(stores: TStores, manifest: IManifest, brand: string): Promise<boolean> {
  const markers = new Set<string>();
  const expected = new Map<string, string>();
  for (const side of RELEASE_SIDES) {
    for (const file of manifest.files[side]) {
      const key = releaseArtifactBindingKey(side, file.key);
      if (!key || !releaseManifestOfBinding(key)?.startsWith(brand + '@')) continue;
      markers.add(key);
      expected.set(side + '/' + file.key, file.sha256);
    }
  }
  if (!markers.size) return false;
  for (const marker of markers) {
    const response = await stores.private.get(marker);
    if (!response.ok) return false;
    const text = await response.text();
    const held = parseReleaseArtifactBinding(marker, JSON.parse(text));
    if (!held) return false;
    if (Object.keys(held.public).length > 0) {
      const publicMarker = await stores.public.get(marker);
      if (!publicMarker.ok || await publicMarker.text() !== await releaseArtifactHash(text)) return false;
    }
    for (const side of RELEASE_SIDES) {
      let valid = true;
      await putAll(Object.entries(held[side]), async ([key, digest]) => {
        if (key !== releaseManifestOfBinding(marker) && expected.get(side + '/' + key) !== digest) valid = false;
        const stored = await stores[side].get(key);
        if (!stored.ok || await releaseArtifactHash(new Uint8Array(await stored.arrayBuffer())) !== digest) valid = false;
      }, 8);
      if (!valid) return false;
    }
  }
  return true;
}

async function verifyPayload(bundle: NonNullable<ReturnType<typeof unpack>>, target: IPublishTarget): Promise<boolean> {
  if (target.requireClean && bundle.manifest.provenance?.dirty !== false) return false;
  const { manifest } = bundle;
  for (const side of RELEASE_SIDES) {
    for (const { key, sha256 } of manifest.files[side]) {
      const name = side + '/' + key;
      const bytes = bundle.files.get(name);
      if (!bytes || await releaseArtifactHash(bytes) !== sha256) return false;
      bundle.files.delete(name);
    }
  }
  return bundle.files.size === 0;
}

/** A read-only plan cannot unlock a catalogue. Only an authorized re-push of
 * the accepted build can finish its saved pair of CAS writes after lease expiry. */
export async function retryPaletteCatalogue(config: Pick<IRootCodeIoConfig, 'database' | 'target' | 'storeFetch'>, retry: IRetry): Promise<Response | null> {
  const { projectId, target, request, action, authorize } = retry;
  if (!target.palette || target.name !== 'palettes/' + target.palette) return null;
  const pending = await config.database.prepare(`SELECT o.operation_id, c.deadline_ms - ${PROJECT_IO_SQL_NOW} AS remaining
FROM project_io_operations o JOIN project_io_catalogues c USING(operation_id)
JOIN project_io_catalogue_plans p USING(operation_id)
WHERE o.project_id=? AND o.target_name=? AND c.brand=? AND o.permission='code.release' AND c.state<>'completed' LIMIT 1`)
    .bind(projectId, target.name, target.palette).first<{ operation_id: string; remaining: number }>();
  if (!pending) return null;
  if (pending.remaining > 0) {
    const seconds = Math.ceil(pending.remaining / 1000);
    return failResponse(409, 'RELEASE_IN_PROGRESS', `A release still holds the catalogue lease. Retry the same build in ${seconds}s.`);
  }
  const conflict = () => failResponse(409, 'RELEASE_CONFLICT', 'An interrupted release is bound to other bytes. Retry the original build.');
  const bundle = action === 'push' ? unpack(new Uint8Array(await request.clone().arrayBuffer())) : null;
  const manifest = action === 'plan' ? manifestOf(await request.clone().json().catch(() => null)) : bundle?.manifest;
  if (!manifest) return conflict();
  const expected = await releaseArtifactHash(JSON.stringify([manifest.catalogs, manifest.files]));
  if (action === 'plan') {
    await authorize();
    if (await pendingBuildHash(config, pending.operation_id, config.storeFetch) !== expected) return conflict();
    const need = Object.fromEntries(RELEASE_SIDES.map((side) => [side, manifest.files[side].map((file) => file.key)]));
    return jsonResponse(200, { ok: true, target: target.name, fresh: [], same: 0, rebuilt: 0, kept: 0, conflicts: [], need });
  }
  if (!bundle || !await verifyPayload(bundle, target)) return conflict();
  const brand = target.palette;
  const result = await reconcileCatalogue(config, pending.operation_id, {
    authorize, send: config.storeFetch,
    verify: async (stores, buildHash) => buildHash === expected && checkBoundFiles(stores, manifest, brand),
  });
  if (!result.ok) return conflict();
  return null;
}
