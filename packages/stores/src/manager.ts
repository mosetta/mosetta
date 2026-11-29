import { ConnectorHandle } from './handle';
import { opsOf } from './model';
import { tileHostOf } from './tileHosts';
import type { IStoreConnector, TStoreKind, TStoreOp } from './model';

/**
 * A list of store connectors + selection by store and REQUIRED OPERATIONS. The consumer never asks
 * about the transport: "give me content that can put" — and works with the handle.
 */
export class StoreConnectors {
  private readonly connectors: readonly IStoreConnector[];

  private readonly fetchImpl?: typeof fetch;

  constructor(connectors: readonly IStoreConnector[], fetchImpl?: typeof fetch) {
    this.connectors = connectors;
    this.fetchImpl = fetchImpl;
  }

  /** the store's first connector with ALL required operations; none — null (not an error) */
  pick(store: TStoreKind, ...need: TStoreOp[]): ConnectorHandle | null {
    const hit = this.connectors.find((p) => p.store === store && need.every((op) => opsOf(p).has(op)));
    return hit ? new ConnectorHandle(hit, this.fetchImpl) : null;
  }

  /** the same, among the stores of one tile host (`tileHostOf`) */
  pickIn(tileHost: string, store: TStoreKind, ...need: TStoreOp[]): ConnectorHandle | null {
    const hit = this.connectors.find((p) => tileHostOf(p) === tileHost && p.store === store && need.every((op) => opsOf(p).has(op)));
    return hit ? new ConnectorHandle(hit, this.fetchImpl) : null;
  }
}
