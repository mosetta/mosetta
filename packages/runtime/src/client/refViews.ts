import { SingleDiToken } from '@mosetta/di';

/**
 * The views the editor chose for providers, by provider name (i18n → { lang: 'ru' }). Every
 * application gets an empty store at birth; in a preview the editor's bridge fills it, on a live
 * page it stays empty — every view is null there.
 */
export interface IRefViews {
  snapshot(): Readonly<Record<string, unknown>>;
  subscribe(listener: () => void): () => void;
  set(views: Readonly<Record<string, unknown>>): void;
}

export const REF_VIEWS_TOKEN = new SingleDiToken<IRefViews>('@mosetta/runtime/ref-views');

export class MemoryRefViews implements IRefViews {
  private views: Readonly<Record<string, unknown>> = Object.freeze({});

  private readonly listeners = new Set<() => void>();

  readonly snapshot = (): Readonly<Record<string, unknown>> => this.views;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  set(views: Readonly<Record<string, unknown>>): void {
    if (views === this.views) return;
    this.views = views;
    for (const listener of [...this.listeners]) listener();
  }
}
