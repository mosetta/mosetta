import { parseReleaseArtifactBinding, releaseArtifactBindingKey, releaseArtifactHash, releaseManifestOfBinding, RELEASE_SIDES, ReleaseRefused } from '@mosetta/build/release-artifacts';
import type { CodeIoSession } from '@mosetta/server-action/server';

interface IFile { key: string; sha256: string }

type TManifest = {
  files: Record<'public' | 'private', IFile[]>;
  catalogs: unknown;
};

async function verifyDeclaredFiles(stores: CodeIoSession, manifest: TManifest): Promise<void> {
  const markers = new Set<string>();
  for (const side of RELEASE_SIDES) {
    for (const { key } of manifest.files[side]) {
      const marker = releaseArtifactBindingKey(side, key);
      if (marker && releaseManifestOfBinding(marker)) markers.add(marker);
    }
  }
  for (const marker of markers) {
    const response = await stores.private.get(marker);
    if (response.status === 404) continue;
    if (!response.ok) throw new ReleaseRefused('push refused: cannot verify the existing release binding');
    const binding = parseReleaseArtifactBinding(marker, await response.json());
    if (!binding) throw new ReleaseRefused('push refused: malformed release binding');
    // A replan can skip already catalogued files, including styles and source maps.
    // Check their declared hashes even when the CLI was not asked to send the bytes.
    for (const side of RELEASE_SIDES) {
      for (const { key, sha256 } of manifest.files[side]) {
        if (releaseArtifactBindingKey(side, key) !== marker || key === releaseManifestOfBinding(marker)) continue;
        if (binding[side][key] !== sha256) {
          throw new ReleaseRefused(`push refused: ${key} is bound to other bytes — retry the original build or raise the version`);
        }
      }
    }
  }
}

/** Pin the accepted build in the existing private CAS receipt. The transport
 * keeps its own digest of the complete original tar, including provenance. */
export async function paletteReleaseStores(stores: CodeIoSession, manifest: TManifest): Promise<Pick<CodeIoSession, 'public' | 'private' | 'prepareIndexes'>> {
  await verifyDeclaredFiles(stores, manifest);
  const buildHash = await releaseArtifactHash(JSON.stringify([manifest.catalogs, manifest.files]));
  return {
    public: stores.public, private: stores.private,
    prepareIndexes: (plan: Parameters<CodeIoSession['prepareIndexes']>[0]): Promise<void> => {
      const receipt = { ...plan, buildHash };
      return stores.prepareIndexes(receipt);
    },
  };
}
