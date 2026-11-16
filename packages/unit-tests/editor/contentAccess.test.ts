import { describe, expect, it } from 'vitest';
import type { ICaller } from '../../server-action/src/core/core';
import type { ICreateSchema } from '../../server-action/src/server/server';
import { ProjectAccess } from '../../server-action/src/access/access';
import { ContentRepository } from '../../content/src/repository';
import type { IContentTransport } from '../../content/src/transport';
import type { ContentKind } from '../../content/src/model';
import { ContentAction, CONTENT_EDIT, CONTENT_PUBLISH, CONTENT_DELETE } from '../../editor/tiles/content/contentBase';

type TInput = { name?: string; kind?: ContentKind; scopeId?: string };
class Read extends ContentAction<TInput, {}> {
  protected inputSchema(builder: ICreateSchema['builder']) {
    return builder.object({ name: builder.string().optional(), kind: builder.enum(['pages', 'prefabs']).optional(), scopeId: builder.string().optional() });
  }

  protected run() {
    return Promise.resolve({});
  }
}
class Write extends Read {
  protected override readonly permission: string = CONTENT_EDIT;
}
class Publish extends Read {
  protected override readonly permission: string = CONTENT_PUBLISH;
}
class Delete extends Read {
  protected override readonly permission: string = CONTENT_DELETE;
}
class Create extends Write {
  protected override readonly targetScope = true;
}

function setup() {
  const objects = new Map<string, unknown>([
    ['pages/blogPost/page.json', { scopeId: 'blog', accessVersion: 1, live: null, versions: {} }],
    ['pages/home/page.json', { scopeId: 'common', accessVersion: 1, live: null, versions: {} }],
    ['prefabs/footer/prefab.json', { scopeId: 'blog', accessVersion: 1, live: null, versions: {} }],
    ['pages/unmigrated/page.json', { live: null, versions: {} }],
  ]);
  const transport: IContentTransport = {
    read: (key) => Promise.resolve(objects.get(key) ?? null),
    write: (key, value) => {
      objects.set(key, value);
      return Promise.resolve();
    }, delete: (key) => {
      objects.delete(key);
      return Promise.resolve();
    },
    list: () => Promise.resolve([]), keys: () => Promise.resolve([]),
  };
  const content = new ContentRepository(transport);
  const request = ProjectAccess.withContext(new Request('https://site.test'), { projectId: 'project', scopeIds: ['common', 'blog'] });
  const person = (...permissions: string[]): ICaller => ({ id: 'alice', may: permissions.map((permission) => ({ projectId: 'project', permission, scopeId: 'blog' })) });
  const call = (action: Read, caller: ICaller | null, input: TInput = {}) => action.authorize({ caller, request, input, block: null });
  return { content, request, person, call };
}

describe('content authorization at the saved resource scope', () => {
  it('reads pages and prefabs using their persisted scope, ignoring a scope supplied with an existing name', async () => {
    const { content, person, call } = setup();
    expect(await call(new Read(content), person('content.read'), { name: 'blogPost', scopeId: 'common' })).toBe(true);
    expect(await call(new Read(content), person('content.read'), { name: 'footer', kind: 'prefabs' })).toBe(true);
    expect((await call(new Read(content), person('content.read'), { name: 'home', scopeId: 'blog' }) as Response).status).toBe(404);
  });

  it('returns indistinguishable missing responses for hidden, absent and unmigrated resources', async () => {
    const { content, person, call } = setup();
    const responses = await Promise.all(['home', 'absent', 'unmigrated'].map((name) => call(new Read(content), person('content.read'), { name })));
    expect(responses.every((response) => response instanceof Response && response.status === 404)).toBe(true);
    expect(new Set(await Promise.all(responses.map((response) => (response as Response).text()))).size).toBe(1);
  });

  it('keeps read, edit, publish and full deletion independent', async () => {
    const { content, person, call } = setup();
    expect(await call(new Write(content), person('content.edit'), { name: 'blogPost' })).toBe(true);
    expect((await call(new Read(content), person('content.edit'), { name: 'blogPost' }) as Response).status).toBe(404);
    expect(await call(new Publish(content), person('content.edit'), { name: 'blogPost' })).toBe(false);
    expect(await call(new Delete(content), person('content.publish'), { name: 'blogPost' })).toBe(false);
    expect(await call(new Delete(content), person('content.delete'), { name: 'blogPost' })).toBe(true);
  });

  it('requires an explicit known creation scope and rejects a foreign project allowance', async () => {
    const { content, person, call } = setup();
    expect(await call(new Create(content), person('content.edit'), { name: 'newPage', scopeId: 'blog' })).toBe(true);
    expect(await call(new Create(content), person('content.edit'), { name: 'newPage' })).toBe(false);
    expect(await call(new Create(content), person('content.edit'), { scopeId: 'unknown' })).toBe(false);
    expect(await call(new Write(content), { id: 'alice', may: [{ projectId: 'foreign', permission: '*', scopeId: '*' }] }, { name: 'blogPost' })).toBe(false);
  });

  it('does not infer a target context from even a universal caller', async () => {
    const { content, person } = setup();
    expect(await new Read(content).authorize({ caller: person('content.read'), input: { name: 'blogPost' }, request: new Request('https://site.test'), block: null })).toBe(false);
  });
});
