import type { IClosureEntry, TileCatalogIndex } from './bootstrapCatalog';

const DEP_PREFIX = '_ns_package_t_package_n_';
const STYLESHEET_PATIENCE_MS = 5000;

/**
 * Injects tile stylesheets in cascade order (package dependencies before module CSS)
 * and awaits each injected link up to a bounded patience timeout.
 */
export class StylesheetInjector {
  private readonly injected = new Map<string, Promise<void>>();

  private readonly cssReady = new Map<string, Promise<void>>();

  constructor(
    private readonly catalog: TileCatalogIndex,
    private readonly doc: Document = document,
    private readonly patienceMs: number = STYLESHEET_PATIENCE_MS,
  ) {}

  ensureCss(ref: string, providerBase: string): Promise<void> {
    const known = this.cssReady.get(ref);
    if (known) return known;
    const ready = this.loadClosureCss(ref, providerBase).catch(() => undefined);
    this.cssReady.set(ref, ready);
    return ready;
  }

  injectOnce(href: string): Promise<void> {
    const ours = this.injected.get(href);
    if (ours) return ours;
    for (const existing of this.doc.querySelectorAll('link[rel="stylesheet"]')) {
      if ((existing as HTMLLinkElement).href === href) return Promise.resolve();
    }
    const link = this.doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    const ready = this.awaitSheet(link);
    this.injected.set(href, ready);
    this.doc.head.appendChild(link);
    return ready;
  }

  private async loadClosureCss(ref: string, providerBase: string): Promise<void> {
    const closure = await this.catalog.closureOf(ref, providerBase);
    const sheets: Promise<void>[] = [];
    this.enqueueLayer(closure, true, sheets);
    this.enqueueLayer(closure, false, sheets);
    await Promise.all(sheets);
  }

  private enqueueLayer(
    closure: Map<string, IClosureEntry>,
    pkgLayer: boolean,
    sheets: Promise<void>[],
  ): void {
    for (const [id, { entity, at }] of closure) {
      if (id.startsWith(DEP_PREFIX) !== pkgLayer) continue;
      for (const asset of entity?.assets ?? []) {
        if (asset.endsWith('.css')) {
          sheets.push(this.injectOnce(this.catalog.artifactUrl(id, asset, at)));
        }
      }
    }
  }

  private awaitSheet(link: HTMLLinkElement): Promise<void> {
    if (link.sheet) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        clearTimeout(timer);
        link.removeEventListener('load', done);
        link.removeEventListener('error', done);
        resolve();
      };
      timer = setTimeout(done, this.patienceMs);
      link.addEventListener('load', done);
      link.addEventListener('error', done);
    });
  }
}
