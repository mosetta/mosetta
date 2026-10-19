import { ProviderHandle } from './handle';
import { opsOf } from './model';
import { sourceOf } from './sources';
import type { IProvider, ProviderOp, StoreKind } from './model';

/**
 * A provider list + selection by store and REQUIRED OPERATIONS. The consumer never asks about
 * the transport: "give me content that can put" — and works with the handle.
 */
export class ProviderManager {
  private readonly providers: readonly IProvider[];

  private readonly fetchImpl?: typeof fetch;

  constructor(providers: readonly IProvider[], fetchImpl?: typeof fetch) {
    this.providers = providers;
    this.fetchImpl = fetchImpl;
  }

  /** the store's first provider with ALL required operations; none — null (not an error) */
  pick(store: StoreKind, ...need: ProviderOp[]): ProviderHandle | null {
    const hit = this.providers.find((p) => p.store === store && need.every((op) => opsOf(p).has(op)));
    return hit ? new ProviderHandle(hit, this.fetchImpl) : null;
  }

  /** the same, among the stores of one code source (`sourceOf`) */
  pickIn(source: string, store: StoreKind, ...need: ProviderOp[]): ProviderHandle | null {
    const hit = this.providers.find((p) => sourceOf(p) === source && p.store === store && need.every((op) => opsOf(p).has(op)));
    return hit ? new ProviderHandle(hit, this.fetchImpl) : null;
  }
}
