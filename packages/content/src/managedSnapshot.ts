import type { IContentTransport } from './transport';
import { ContentTransportError } from './transport';
import { ContentError } from './repository';
import { metaPath } from './paths';
import { parseContentPath } from './policy';
import type { TContentKind } from './model';
import type { IContentMutationTarget } from './mutations';
import { managedTransport, requireResourceTarget } from './managed';
import type { IManagedContentTransport, IManagedContentObject } from './managed';

/** One read workflow: every protected object/list must carry the same authoritative resource tuple. */
export class ManagedContentSnapshot implements IContentTransport {
  private readonly targets = new Map<string, IContentMutationTarget>();

  private readonly managed: IManagedContentTransport;

  constructor(private readonly transport: IContentTransport) {
    this.managed = managedTransport(transport);
  }

  private remember(key: string, target: IContentMutationTarget): void {
    const parsed = parseContentPath(key);
    if (!parsed || !('name' in parsed)) return;
    const resource = `${parsed.collection}/${parsed.name}`;
    const old = this.targets.get(resource);
    if (old && JSON.stringify(old) !== JSON.stringify(target)) throw new ContentError('CONFLICT', 'Resource changed during read');
    this.targets.set(resource, target);
  }

  target(kind: TContentKind, name: string): IContentMutationTarget {
    return requireResourceTarget(this.targets.get(`${kind}/${name}`));
  }

  async read(key: string): Promise<unknown> {
    const parsed = parseContentPath(key);
    if (!parsed || !['meta', 'version', 'draft'].includes(parsed.kind)) return this.transport.read(key);
    const result = await this.managed.readManaged(key);
    if (!result) return null;
    this.remember(key, result.target); return result.document;
  }

  private async objects(prefix: string): Promise<readonly IManagedContentObject[]> {
    const objects = await this.managed.listManaged(prefix);
    for (const one of objects) this.remember(one.key, one.target);
    return objects;
  }

  async list(prefix: string): Promise<string[]> {
    const objects = await this.objects(prefix);
    if (prefix.endsWith('/drafts/')) return objects.filter((one) => one.key.endsWith('.json')).map((one) => one.key.slice(prefix.length, -5)).sort();
    const kind = prefix.slice(0, -1) as TContentKind; const keys = new Set(objects.map((one) => one.key));
    return [...new Set(objects.map((one) => one.key.slice(prefix.length).split('/')[0]))].filter((name) => keys.has(metaPath(kind, name))).sort();
  }

  async keys(prefix: string): Promise<string[]> {
    return /^(pages|prefabs)\/(?:[a-z][A-Za-z0-9]*\/drafts\/)?$/.test(prefix) ? (await this.objects(prefix)).map((one) => one.key).sort() : this.transport.keys(prefix);
  }

  write(): Promise<void> {
    return Promise.reject(new ContentTransportError(403, 'Managed reads cannot write'));
  }

  delete(): Promise<void> {
    return Promise.reject(new ContentTransportError(403, 'Managed reads cannot delete'));
  }
}
