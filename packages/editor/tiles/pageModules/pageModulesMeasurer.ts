// Fetches and weighs a served preview page, its release manifests, and all referenced assets/fonts.
import { parseReleaseManifest, releaseManifestKeyOf } from '@mosetta/runtime/catalog';
import { parseBlueprintRef } from '@mosetta/runtime/naming';
import { EditorRequestError } from '../../src/errors';
import { ServedPageAnalyzer, ServedPageParser } from './servedPage';
import type { ICatalogItem, IFileSize, IFontFace, ILoadedFont, IServedFile } from './servedPage';

export interface IMeasuredPage {
  readonly files: readonly IServedFile[];
  readonly sizes: ReadonlyMap<string, IFileSize>;
  readonly html: IFileSize;
  readonly faces: readonly IFontFace[];
  readonly catalog: readonly ICatalogItem[];
  readonly at: Date;
}

interface IFileMeasure {
  readonly size: IFileSize;
  readonly text?: string;
}

/** Measures served preview pages and caches immutable file weights and module catalogs per window. */
export class PageModulesMeasurer {
  private readonly catalogs = new Map<string, Promise<ICatalogItem[]>>();

  private readonly measures = new Map<string, Promise<IFileMeasure | null>>();

  clearCatalogs(): void {
    this.catalogs.clear();
  }

  async measurePage(
    pageUrl: string,
    signal: AbortSignal,
    loadedFonts: () => Promise<readonly ILoadedFont[]>,
  ): Promise<IMeasuredPage> {
    const res = await fetch(pageUrl, { credentials: 'same-origin', signal });
    if (!res.ok) throw new EditorRequestError(`the preview answered ${res.status}`, res.status);
    const page = await res.arrayBuffer();
    const html: IFileSize = { bytes: page.byteLength, gzip: await PageModulesMeasurer.gzipped(page) };
    const served = ServedPageParser.readServedPage(new TextDecoder().decode(page), res.url || pageUrl);
    const catalog = await this.catalogsFor(served.files);
    const sizes = new Map<string, IFileSize>();
    const faces: IFontFace[] = [];
    const named: IServedFile[] = [];
    await PageModulesMeasurer.inTurns(served.files, async (file) => {
      const measure = await this.measureFile(file);
      if (!measure) return;
      sizes.set(file.url, measure.size);
      if (measure.text === undefined) return;
      faces.push(...ServedPageParser.readFontFaces(measure.text, file.url));
      for (const more of ServedPageParser.readStylesheet(measure.text, file.url)) {
        if (!served.files.some((k) => k.url === more.url) && !named.some((k) => k.url === more.url)) named.push(more);
      }
    });
    if (signal.aborted) throw new DOMException('the page is read again', 'AbortError');
    const files = ServedPageParser.markUnusedFonts(
      [...served.files, ...named],
      faces,
      faces.length ? await loadedFonts() : [],
    );
    if (signal.aborted) throw new DOMException('the page is read again', 'AbortError');
    await PageModulesMeasurer.inTurns(files.slice(served.files.length).filter((f) => !f.unused), async (file) => {
      const measure = await this.measureFile(file);
      if (measure) sizes.set(file.url, measure.size);
    });
    return { files, sizes, html, faces, catalog, at: new Date() };
  }

  private async catalogsFor(files: readonly IServedFile[]): Promise<ICatalogItem[]> {
    const urls = new Set<string>();
    for (const file of files) {
      if (!file.moduleId) continue;
      const parsed = parseBlueprintRef(file.moduleId);
      if (!parsed || parsed.version === 'live') continue;
      const root = ServedPageParser.moduleRootOf(new URL(file.url));
      if (root) urls.add(`${root}${releaseManifestKeyOf(parsed.pkg, parsed.version)}`);
    }
    const lists = await Promise.all([...urls].map((url) => this.manifestAt(url)));
    const byId = new Map<string, ICatalogItem>();
    for (const list of lists) {
      for (const item of list) {
        if (item?.id && !byId.has(item.id)) byId.set(item.id, item);
      }
    }
    return [...byId.values()];
  }

  private manifestAt(url: string): Promise<ICatalogItem[]> {
    let known = this.catalogs.get(url);
    if (!known) {
      known = fetch(url)
        .then((res) => (res.ok ? res.json() as Promise<unknown> : null))
        .then((raw) => (parseReleaseManifest<ICatalogItem>(raw)?.entities ?? []) as ICatalogItem[])
        .catch(() => {
          this.catalogs.delete(url);
          return [];
        });
      this.catalogs.set(url, known);
    }
    return known;
  }

  private measureFile(file: IServedFile): Promise<IFileMeasure | null> {
    const known = this.measures.get(file.url);
    if (known) return known;
    const made = (async (): Promise<IFileMeasure | null> => {
      const got = await fetch(file.url).catch(() => fetch(file.url, { cache: 'no-store' }));
      if (!got.ok) return null;
      const bytes = await got.arrayBuffer();
      return {
        size: { bytes: bytes.byteLength, gzip: ServedPageAnalyzer.isText(file) ? await PageModulesMeasurer.gzipped(bytes) : null },
        ...(file.kind === 'css' ? { text: new TextDecoder().decode(bytes) } : {}),
      };
    })().catch(() => null);
    this.measures.set(file.url, made);
    void made.then((measure) => {
      if (!measure) this.measures.delete(file.url);
    });
    return made;
  }

  private static async gzipped(bytes: ArrayBuffer): Promise<number | null> {
    const Compression = (globalThis as { CompressionStream?: typeof CompressionStream }).CompressionStream;
    const body = new Response(bytes).body;
    if (!Compression || !body) return null;
    return (await new Response(body.pipeThrough(new Compression('gzip'))).arrayBuffer()).byteLength;
  }

  private static async inTurns<T>(items: readonly T[], work: (item: T) => Promise<void>, width = 6): Promise<void> {
    let next = 0;
    const lane = async (): Promise<void> => {
      while (next < items.length) await work(items[next++]);
    };
    await Promise.all(Array.from({ length: Math.min(width, items.length) }, lane));
  }
}

export const defaultPageModulesMeasurer = new PageModulesMeasurer();
