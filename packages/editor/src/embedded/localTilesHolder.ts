// Local ITilesHolder for @mosetta/editor/embedded: resolves directly registered tiles (both the
// editor's own tiles and the host site's tiles) synchronously, with optional fallback to an outer
// runtime holder.
import { AppError } from '@mosetta/core';
import { parseReference } from '@mosetta/react';
import type { ILoadedTile, ITilesHolder } from '@mosetta/runtime/client';

class EmbeddedTileNotFoundError extends AppError {
  constructor(moduleId: string) {
    super({ appErrorType: 'EmbeddedTileNotFoundError', message: `Embedded tile not found: ${moduleId}` });
  }
}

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

  async loadModule(moduleId: string, providerBase?: string): Promise<ILoadedTile> {
    if (this.modules.has(moduleId)) return this.getModule(moduleId);
    if (this.fallback?.loadModule) return this.fallback.loadModule(moduleId, providerBase);
    return this.getModule(moduleId);
  }
}
