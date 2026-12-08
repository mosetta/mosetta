import { JSDOM } from 'jsdom';

const INSTALLED_DOM_KEYS = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'SVGElement',
  'Element',
  'Node',
  'Event',
  'CustomEvent',
  'MouseEvent',
  'KeyboardEvent',
  'InputEvent',
  'MutationObserver',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

/**
 * Manages a DOM container for `renderTile`: reuses an existing DOM (such as Vitest's `jsdom`
 * environment) or creates and cleans up an isolated JSDOM instance when running under Node.
 */
export class DomTestHost {
  readonly document: Document;

  readonly window: Window & typeof globalThis;

  readonly container: HTMLElement;

  private readonly ownDom: JSDOM | null;

  private readonly savedGlobals = new Map<string, PropertyDescriptor | undefined>();

  private readonly previousActFlag: unknown;

  private disposed = false;

  constructor(url = 'https://test.mosetta.local/') {
    const g = globalThis as Record<string, unknown>;
    this.previousActFlag = g.IS_REACT_ACT_ENVIRONMENT;
    g.IS_REACT_ACT_ENVIRONMENT = true;

    if (typeof globalThis.document === 'undefined') {
      const dom = new JSDOM('<!doctype html><html><body></body></html>', {
        url,
        pretendToBeVisual: true,
      });
      this.ownDom = dom;
      this.installGlobals(dom);
      this.document = dom.window.document;
      this.window = dom.window as unknown as Window & typeof globalThis;
    } else {
      this.ownDom = null;
      this.document = globalThis.document;
      this.window = globalThis.window;
    }

    this.container = this.document.createElement('div');
    this.container.setAttribute('data-mosetta-test-root', '');
    this.document.body.appendChild(this.container);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.container.remove();
    const g = globalThis as Record<string, unknown>;
    if (this.previousActFlag === undefined) {
      delete g.IS_REACT_ACT_ENVIRONMENT;
    } else {
      g.IS_REACT_ACT_ENVIRONMENT = this.previousActFlag;
    }
    if (this.ownDom) {
      this.restoreGlobals();
      this.ownDom.window.close();
    }
  }

  private installGlobals(dom: JSDOM): void {
    const g = globalThis as Record<string, unknown>;
    const win = dom.window as unknown as Record<string, unknown>;
    for (const key of INSTALLED_DOM_KEYS) {
      this.savedGlobals.set(key, Object.getOwnPropertyDescriptor(g, key));
      const value = key === 'window' ? dom.window : win[key];
      if (value !== undefined) {
        Object.defineProperty(g, key, { value, configurable: true, writable: true });
      }
    }
  }

  private restoreGlobals(): void {
    const g = globalThis as Record<string, unknown>;
    for (const [key, descriptor] of this.savedGlobals) {
      if (descriptor === undefined) {
        delete g[key];
      } else {
        Object.defineProperty(g, key, descriptor);
      }
    }
    this.savedGlobals.clear();
  }
}
