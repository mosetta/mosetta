import { z } from 'zod';
import { authorityFixture } from '../platform/contentExecutorFixture';
import { RootContentExecutor } from '../../host-platform/src/authorities';
import type { TContentPhysicalGate } from '../../host-platform/src/authorities';
import { RootContentController } from '../../host-platform/src/authorities';
import { FixedCredentialResourceAuthority } from '../../host-platform/src/authorities';
import { FixedCredentialStoreReadAuthority, ResourceStoreCapability } from '../../host-platform/src/authorities';
import { SqlContentManifest } from '../../tenancy/src/resources/sqlContentManifest';
import { SqlResourceReadGuard } from '../../tenancy/src/resources/sqlReadGuard';
import { SqlResourceOwnership } from '../../tenancy/src/resources/sqlOwnership';
import { CurrentIdentity, IdentitySessionManager } from '../../identity/src/identity';
import { createContentSchemas } from '../../content/src/content';
import { ContentRepository } from '../../content/src/repository';
import { ContentTransportError } from '../../content/src/transport';
import { requireResourceTarget } from '../../content/src/managed';
import type { IManagedContentTransport } from '../../content/src/managed';
import type { IStoreCapability, IStoreConnector, IListedObject, IPutMeta } from '../../stores/src/stores';
import { HostContextCodec } from '../../server-action/src/core/core';
import type { ICaller, ISiteOfCall } from '../../server-action/src/core/core';

export const ROOT = 'shop@1.0.0/page';

class MemoryContentStore implements IStoreCapability {
  readonly data = new Map<string, { body: string; etag: string }>();

  readonly writes: string[] = [];

  private version = 0;

  get(key: string): Promise<Response> {
    const value = this.data.get(key);
    return Promise.resolve(value ? new Response(value.body, { headers: { etag: value.etag } }) : new Response(null, { status: 404 }));
  }

  conditionalGet(key: string, _etag: string | null): Promise<Response> {
    return this.get(key);
  }

  list(prefix: string): Promise<IListedObject[]> {
    return Promise.resolve([...this.data].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, etag: value.etag, size: value.body.length })));
  }

  put(key: string, body: string | Uint8Array, meta: IPutMeta = {}): Promise<Response> {
    const old = this.data.get(key);
    if (meta.ifNoneMatch === '*' && old || meta.ifMatch && old?.etag !== meta.ifMatch) return Promise.resolve(new Response(null, { status: 412 }));
    this.writes.push(key);
    this.data.set(key, { body: typeof body === 'string' ? body : new TextDecoder().decode(body), etag: `"${++this.version}"` });
    return Promise.resolve(new Response(null, { status: 204 }));
  }

  delete(key: string): Promise<Response> {
    this.data.delete(key); return Promise.resolve(new Response(null, { status: 204 }));
  }
}

/** Real Root mutations and reads; only the physical object store is held in memory. */
export async function scopeContentFixture(permissions: readonly string[]) {
  const f = await authorityFixture();
  const made = await f.registry.createScope(f.projectId, { title: 'Blog' });
  if (!made.ok) throw new Error('Could not create fixture scope');
  const blog = made.scope.id;
  const may = permissions.map((permission) => ({ projectId: f.projectId, permission, scopeId: blog }));
  const caller: ICaller = { id: f.person.id, may };
  const pass = await new IdentitySessionManager(f.policy, f.keys, f.sessions).open({ personId: f.person.id, kind: 'program', label: 'Scoped content tool',
    grant: { id: crypto.randomUUID(), ceiling: may } });
  const store = new MemoryContentStore();
  const open = (gate: TContentPhysicalGate): IStoreCapability => ({
    get: (key) => gate(`https://objects.test/${key}`, undefined, () => store.get(key)),
    conditionalGet: (key, etag) => gate(`https://objects.test/${key}`, undefined, () => store.conditionalGet(key, etag)),
    list: async (prefix) => {
      const reply = await gate(`https://objects.test/?prefix=${encodeURIComponent(prefix)}`, undefined, async () => Response.json(await store.list(prefix)));
      return reply.json() as Promise<IListedObject[]>;
    },
    put: (key, body, meta) => gate(`https://objects.test/${key}`, { method: 'PUT', body: typeof body === 'string' ? body : new Uint8Array(body) }, () => store.put(key, body, meta)),
    delete: (key) => gate(`https://objects.test/${key}`, { method: 'DELETE' }, () => store.delete(key)),
  });
  const source = await f.catalogue.source(f.projectId);
  const executor = (token: string) => new RootContentExecutor({ database: f.sql,
    authority: new FixedCredentialResourceAuthority(token, f.verifier, f.current).authority,
    binding: { projectId: f.projectId, sourceKey: f.sourceKey, sourceGeneration: source.sourceGeneration, open },
    schemas: createContentSchemas(z), catalogue: { descriptors: () => Promise.resolve([{ id: ROOT,
      reference: { namespace: 'shop', type: 'component', name: 'page', version: '1.0.0' } }]) } });
  const controller = new RootContentController(f.projectId, (projectId, token) => {
    if (projectId !== f.projectId) throw new Error('Foreign controller project');
    return Promise.resolve(executor(token));
  });
  const commands: Request[] = [];
  const commandStatuses: number[] = [];
  const site = (request: Request, other?: ISiteOfCall): ISiteOfCall => HostContextCodec.siteOfRequest(request, { fetch: async (forwarded: Request) => {
    if (new URL(forwarded.url).pathname !== '/__mosetta__/content/commands') {
      if (!other) return new Response(null, { status: 404 });
      return other.fetch(forwarded.url, { method: forwarded.method, headers: forwarded.headers, body: await forwarded.text() });
    }
    commands.push(forwarded.clone());
    if (forwarded.headers.has('authorization') || forwarded.headers.has('cookie')) throw new Error('Module copied raw credentials');
    const privateRequest = new Request(forwarded);
    privateRequest.headers.set('authorization', 'Bearer ' + pass.accessToken);
    const response = await controller.handle(privateRequest);
    commandStatuses.push(response.status); return response;
  } });
  const primary = new SqlResourceReadGuard(f.sql);
  const readAuthority = await FixedCredentialStoreReadAuthority.bind(f.projectId, pass.accessToken, f.verifier, f.current, primary, new CurrentIdentity(f.sessions, f.sessions));
  const provider: IStoreConnector = { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://objects.test/', bucket: 'content',
    credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture-secret' } } };
  const physicalFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init); const url = new URL(request.url);
    if (url.searchParams.get('list-type') === '2') return Response.json({ Contents: (await store.list(url.searchParams.get('prefix') ?? '')).map(({ key, size, etag }) => ({ Key: key, Size: size, ETag: etag })) });
    return store.get(url.pathname.split('/').slice(2).map(decodeURIComponent).join('/'));
  };
  const cap = new ResourceStoreCapability({ provider, mode: 'read-write' }, readAuthority, primary, physicalFetch, new SqlContentManifest(f.sql));
  const read = async (key: string) => {
    const response = await cap.get(key);
    if (response.status === 404) return null;
    if (!response.ok) throw new ContentTransportError(response.status, 'Fixture managed read refused');
    return { document: await response.json() as unknown, target: requireResourceTarget(JSON.parse(response.headers.get('x-mosetta-resource-target') ?? 'null')) };
  };
  const transport: IManagedContentTransport = {
    read: async (key) => {
      const response = await cap.get(key);
      if (response.status === 404) return null;
      if (!response.ok) throw new ContentTransportError(response.status, 'Fixture read refused');
      return response.json();
    },
    readManaged: read,
    listManaged: (prefix) => cap.list(prefix),
    list: async (prefix) => [...new Set((await cap.list(prefix)).map(({ key }) => key.slice(prefix.length).split('/')[0]))].sort(),
    keys: async (prefix) => (await cap.list(prefix)).map(({ key }) => key),
    write: () => Promise.reject(new ContentTransportError(403, 'Raw fixture writes are forbidden')),
    delete: () => Promise.reject(new ContentTransportError(403, 'Raw fixture deletes are forbidden')),
  };
  const seed = async (kind: 'pages' | 'prefabs', name: string, scopeId: string, document: unknown, type?: 'unit') => {
    const result = await executor(f.tokens.accessToken).create({ kind, name, scopeId, document, ...(type ? { type } : {}) });
    if (!result.ok) throw new Error(`Fixture seed refused: ${result.code}`);
    return result;
  };
  return { projectId: f.projectId, blog, caller, transport, content: new ContentRepository(transport), site, seed, commands, commandStatuses,
    writes: store.writes, ownership: new SqlResourceOwnership(f.sql), manifests: new SqlContentManifest(f.sql),
    stored: (key: string): unknown => JSON.parse(store.data.get(key)?.body ?? 'null') };
}
