// Local ITilesHolder for @mosetta/editor/embedded: resolves directly registered tiles (both the
// editor's own tiles and the host site's tiles) synchronously, with optional fallback to an outer
// runtime holder.
import { parseReference } from '@mosetta/react/internal';
import type { ILoadedTile, ITilesHolder } from '@mosetta/runtime/client';
import { EditorError } from '../errors';

/** Raised when an embedded editor tile module cannot be found in local or fallback holders. */
export class EmbeddedTileNotFoundError extends EditorError {
  readonly moduleId: string;

  constructor(moduleId: string) {
    super({
      appErrorType: 'EMBEDDED_TILE_NOT_FOUND',
      message: `Embedded tile not found: ${moduleId}`,
      status: 404,
      exposure: 'public',
      details: { moduleId },
    });
    this.moduleId = moduleId;
  }
}

/** Synchronous tile holder backed by an in-memory registry with optional outer fallback. */
export class LocalTilesHolder implements ITilesHolder {
  private readonly modules = new Map<string, unknown>();

  constructor(
    entries: Readonly<Record<string, unknown>>,
    private readonly fallback: ITilesHolder | null = null,
  ) {
    for (const [id, mod] of Object.entries(entries)) {
      this.modules.set(id, mod);
    }
  }

  getModule(moduleId: string): ILoadedTile {
    if (this.modules.has(moduleId)) {
      return {
        reference: parseReference(moduleId),
        module: this.modules.get(moduleId),
      };
    }
    if (this.fallback) return this.fallback.getModule(moduleId);
    return {
      reference: parseReference(moduleId),
      module: undefined,
      error: new EmbeddedTileNotFoundError(moduleId),
    };
  }

  loadModule(moduleId: string, providerBase?: string): Promise<ILoadedTile> {
    if (this.modules.has(moduleId)) return Promise.resolve(this.getModule(moduleId));
    if (this.fallback?.loadModule) return this.fallback.loadModule(moduleId, providerBase);
    return Promise.resolve(this.getModule(moduleId));
  }
}
