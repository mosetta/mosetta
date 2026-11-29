import type { IContentMeta, TContentKind } from './model';
import {
  GENERATION_PATH,
  goneKey,
  listPrefix,
  metaPath,
  parsePublishedKey,
  PUBLISHED_PREFIX,
  publishedKey,
  underFrozenRoute,
  versionPath,
} from './paths';
import { EMPTY_ROOTS, parseRoots, ROOTS_PATH, rootsEntryOf, withRootsEntry } from './roots';
import type { IBlueprintManifest, IRootsEntry } from './roots';
import type { IContentTransport } from './transport';

/** Synchronizes live-site publish markers, gone markers, roots hints, and generation markers. */
export class ContentPublishSync {
  constructor(private readonly transport: IContentTransport) {}

  async livePatterns(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const key of await this.transport.keys(PUBLISHED_PREFIX)) {
      const route = parsePublishedKey(key.slice(PUBLISHED_PREFIX.length));
      if (route) out.set(route.name, route.pattern);
    }
    return out;
  }

  async syncRoots(kind: TContentKind, name: string, entry: IRootsEntry | null): Promise<void> {
    try {
      let stored: unknown;
      try {
        stored = await this.transport.read(ROOTS_PATH);
      } catch {
        // fallback: unreadable roots hint is left untouched rather than overwritten blind
        return;
      }
      const current = stored == null ? await this.deriveRoots() : parseRoots(stored);
      await this.transport.write(ROOTS_PATH, withRootsEntry(current, kind, name, entry));
    } catch {
      // fallback: stores that derive roots themselves (dev) refuse roots.json writes safely
    }
  }

  private async deriveRoots(): Promise<IBlueprintManifest> {
    let file = EMPTY_ROOTS;
    for (const kind of ['pages', 'prefabs'] as const) {
      for (const entity of await this.transport.list(listPrefix(kind))) {
        const meta = await this.transport.read(metaPath(kind, entity)) as IContentMeta | null;
        if (meta?.live == null) continue;
        const doc = await this.transport.read(versionPath(kind, entity, meta.live));
        if (doc != null) file = withRootsEntry(file, kind, entity, rootsEntryOf(kind, doc));
      }
    }
    return file;
  }

  async markGeneration(): Promise<boolean> {
    try {
      await this.transport.write(GENERATION_PATH, { at: new Date().toISOString(), id: crypto.randomUUID() });
      return true;
    } catch {
      // fallback: stores without generation markers (dev) read anew on every request
      return false;
    }
  }

  async syncMarkers(name: string, live: { pattern: unknown; rev: number } | null): Promise<void> {
    const wanted = live && typeof live.pattern === 'string'
      ? `${PUBLISHED_PREFIX}${publishedKey({ pattern: live.pattern, name, rev: live.rev })}`
      : null;
    if (wanted) await this.transport.write(wanted, {});
    const stale = (await this.transport.keys(PUBLISHED_PREFIX))
      .filter((key) => key !== wanted && parsePublishedKey(key.slice(PUBLISHED_PREFIX.length))?.name === name);
    for (const key of stale) await this.transport.delete(key);
  }

  async markGoneIfUnheld(pattern: string): Promise<void> {
    const heldElsewhere = (await this.transport.keys(PUBLISHED_PREFIX))
      .some((key) => parsePublishedKey(key.slice(PUBLISHED_PREFIX.length))?.pattern === pattern);
    if (!heldElsewhere) await this.transport.write(goneKey(pattern), {});
  }

  async clearGone(pattern: string): Promise<void> {
    await this.transport.delete(goneKey(pattern));
  }

  async findLockedRouteHolder(name: string, pattern: unknown): Promise<string | null> {
    if (typeof pattern !== 'string') return null;
    const holders = (await this.transport.keys(PUBLISHED_PREFIX))
      .map((key) => parsePublishedKey(key.slice(PUBLISHED_PREFIX.length)))
      .filter((route) => route !== null && route.name !== name && underFrozenRoute(pattern, route.pattern));
    for (const route of holders) {
      const meta = (await this.transport.read(metaPath('pages', route!.name))) as IContentMeta | null;
      if (meta?.locked) return route!.name;
    }
    return null;
  }
}
