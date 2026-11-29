import { ConnectorHandle, parseStoreConnectors, StoreConnectors } from '@mosetta/stores';
import type { IStoreConnector, TStoreKind, TStoreOp } from '@mosetta/stores';
import { IDENTITY_HEADER, SITE_HEADER } from '@mosetta/server-action/core';
import { PROJECT_ACCESS_HEADER } from '@mosetta/server-action/access';
import { previewTokenFromRequest } from '../internal/httpHelpers';
import { inwardHeaders } from './shared';
import type { TRequestStoreGrant } from './shared';

/** Options for constructing `FactoryContentStores`. */
export interface IFactoryContentStoresOptions {
  readonly registry: readonly IStoreConnector[];
  readonly fetchImpl: typeof fetch;
  readonly grant: TRequestStoreGrant;
  readonly request: Request;
}

/** Factory pre-reads have the same public/verified-preview policy as the eventual isolate. */
export class FactoryContentStores extends StoreConnectors {
  private readonly content: ConnectorHandle | null;

  constructor(options: IFactoryContentStoresOptions) {
    const { registry, fetchImpl, grant, request } = options;
    super(registry, fetchImpl);
    const provider = registry.find((one) => one.store === 'content');
    if (!provider) {
      this.content = null;
      return;
    }
    const selected = previewTokenFromRequest(request);
    const headers = inwardHeaders(request.headers);
    for (const name of ['authorization', IDENTITY_HEADER, SITE_HEADER, PROJECT_ACCESS_HEADER]) headers.delete(name);
    // Pre-reads use public data or a host-held preview port, never the visitor's credentials.
    const inward = new Request(request.url, { headers, signal: request.signal });
    const stub = grant({ provider, mode: 'read' }, inward, selected ? 'preview' : 'public', []);
    const projected = parseStoreConnectors([{ ...provider, intent: 'read', connector: { transport: 'capability', binding: 'FACTORY_CONTENT' } }], { FACTORY_CONTENT: stub });
    this.content = projected[0] ? new ConnectorHandle(projected[0]) : null;
  }

  override pick(store: TStoreKind, ...need: TStoreOp[]): ConnectorHandle | null {
    return store === 'content' ? this.content && need.every((op) => this.content!.ops.has(op)) ? this.content : null : super.pick(store, ...need);
  }

  override pickIn(host: string, store: TStoreKind, ...need: TStoreOp[]): ConnectorHandle | null {
    return store === 'content' ? this.pick(store, ...need) : super.pickIn(host, store, ...need);
  }
}
