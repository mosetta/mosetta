import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  ContentError,
  ContentRepository,
  ContentTransportError,
} from '@mosetta/content';
import type {
  ICatalogEntry,
  IContentMutationPort,
  IContentMutationTarget,
  IContentReusePort,
  IContentTransport,
  IPageDoc,
  IPrefabDoc,
} from '@mosetta/content';
import { ProjectAccess } from '@mosetta/server-action/access';
import { ENDPOINT_HEADER, IDENTITY_HEADER } from '@mosetta/server-action/core';
import type { ICaller, IPersonalMemory, ISiteOfCall } from '@mosetta/server-action/core';
import type { CatalogService } from '../tiles/content/contentBase';
import {
  CreatePageAction,
  CreatePageDraftAction,
  DeletePageAction,
  DiscardPageDraftAction,
  ForkPageDraftAction,
  MovePageAction,
  PublishPageAction,
  SavePageDraftAction,
} from '../tiles/content/contentMutationActions';
import {
  ListComponentsAction,
  ListPagesAction,
  LoadPageAction,
  LoadPageDraftAction,
  PaletteDraftsAction,
  PaletteRolesAction,
  PrefabTreesAction,
  ProjectConfigAction,
  PublishedPrefabsAction,
  RefreshLiveSiteAction,
} from '../tiles/content/contentReadActions';
import { CONTENT_MEDIA_TOOLS } from '../tiles/content/contentToolsMedia';
import { CONTENT_READ_TOOLS } from '../tiles/content/contentToolsRead';
import { CONTENT_RESOURCE_TOOLS } from '../tiles/content/contentToolsResources';
import { CONTENT_WRITE_TOOLS } from '../tiles/content/contentToolsWrite';
import mcpServer from '../tiles/mcp/mcp.server';
import { PERSONAL_MEMORY_ACTIONS } from '../tiles/memory/personalMemoryActions';
import { PROJECT_MEMORY_ACTIONS } from '../tiles/memory/projectMemoryActions';
import { CONVERSATION_MAX } from '../tiles/memory/memoryLogic';

const PROJECT = 'proj-contract';
const TARGET: IContentMutationTarget = { resourceId: 'res-1', incarnation: 'inc-1', accessVersion: 1 };
const MEM_TARGET = { resourceId: 'notes-1', incarnation: 'inc-1', accessVersion: 1 };
const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const SHA256_HEX = 'a'.repeat(64);
const TICKET_HEX = 'b'.repeat(64);

const SAMPLE_PAGE: IPageDoc = {
  id: 'home',
  reference: '@mosetta/ui@1.0.0/Page',
  pattern: '/',
  children: [{ id: 'hero', reference: '@mosetta/ui@1.0.0/Box', settings: { title: 'Hello' }, children: [] }],
};

const SAMPLE_PREFAB: IPrefabDoc = {
  id: 'card',
  reference: '@mosetta/ui@1.0.0/Page',
  children: [{ id: 'box1', reference: '@mosetta/ui@1.0.0/Box', children: [] }],
};

const SAMPLE_CATALOG_ENTRIES: ICatalogEntry[] = [
  {
    id: '@mosetta/ui@1.0.0/Page',
    reference: { namespace: '@mosetta/ui', name: 'Page', version: '1.0.0' },
    summary: 'Page root',
    isRoot: true,
  } as ICatalogEntry,
  {
    id: '@mosetta/ui@1.0.0/Box',
    reference: { namespace: '@mosetta/ui', name: 'Box', version: '1.0.0' },
    summary: 'Container box',
  } as ICatalogEntry,
];

function makeRequest(url = 'https://site.test/api/test'): Request {
  return ProjectAccess.withContext(new Request(url), { projectId: PROJECT, scopeIds: ['common', 'blog'] });
}

function makeCaller(permissions: string[] = ['content.read', 'content.edit', 'content.publish', 'content.delete'], scopeId = 'common'): ICaller {
  return {
    id: 'user-1',
    kind: 'session',
    via: 'github',
    login: 'alice',
    may: permissions.map((permission) => ({ projectId: PROJECT, permission, scopeId })),
  };
}

function makeForeignCaller(): ICaller {
  return {
    id: 'user-foreign',
    kind: 'session',
    via: 'github',
    login: 'mallory',
    may: [{ projectId: 'other-project', permission: '*', scopeId: '*' }],
  };
}

function makeTransport(initial: Record<string, unknown> = {}): IContentTransport {
  const store = new Map<string, unknown>(Object.entries(initial));
  const targetFor = (key: string): IContentMutationTarget => (
    key.startsWith('prefabs/')
      ? { resourceId: 'res-card', incarnation: 'inc-card', accessVersion: 1 }
      : TARGET
  );
  return {
    read: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    readManaged: vi.fn((key: string) => {
      const document = store.get(key) ?? null;
      return Promise.resolve(document === null ? null : { document, target: targetFor(key) });
    }),
    listManaged: vi.fn((prefix: string) => Promise.resolve(
      [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((key) => ({ key, target: targetFor(key) })),
    )),
    write: vi.fn((key: string, value: unknown) => {
      store.set(key, value);
      return Promise.resolve();
    }),
    delete: vi.fn((key: string) => {
      store.delete(key);
      return Promise.resolve();
    }),
    list: vi.fn((prefix: string) => {
      const names = new Set<string>();
      for (const key of store.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length).split('/')[0];
        if (rest) names.add(rest);
      }
      return Promise.resolve([...names]);
    }),
    keys: vi.fn((prefix: string) => Promise.resolve([...store.keys()].filter((k) => k.startsWith(prefix)))),
  } as IContentTransport;
}

function makeStandardStore(): Record<string, unknown> {
  return {
    'pages/home/page.json': { scopeId: 'common', accessVersion: 1, resourceId: TARGET.resourceId, incarnation: TARGET.incarnation, live: 1, versions: { 1: { at: '2026-01-01T00:00:00Z' } } },
    'pages/home/versions/1.json': SAMPLE_PAGE,
    'pages/home/drafts/draft1.json': { ...SAMPLE_PAGE, seq: 1 },
    'pages/routes.json': { routes: [{ name: 'home', pattern: '/' }] },
    'prefabs/card/prefab.json': { scopeId: 'common', accessVersion: 1, resourceId: 'res-card', incarnation: 'inc-card', live: 1, versions: { 1: { at: '2026-01-01T00:00:00Z' } } },
    'prefabs/card/versions/1.json': SAMPLE_PREFAB,
    'config.json': { siteName: 'Demo' },
  };
}

function makeCatalog(overrides: Partial<CatalogService> = {}): CatalogService {
  return {
    entries: vi.fn(() => Promise.resolve(SAMPLE_CATALOG_ENTRIES)),
    distributions: vi.fn(() => Promise.resolve([])),
    libraryPrefabs: vi.fn(() => Promise.resolve([])),
    roles: vi.fn(() => Promise.resolve([{ palette: '@mosetta/editor', roles: ['workbench'] }])),
    drafts: vi.fn(() => Promise.resolve([{ palette: '@mosetta/ui', drafts: ['d1'] }])),
    knownReferences: vi.fn(() => Promise.resolve(new Set(['@mosetta/ui@1.0.0/Page', '@mosetta/ui@1.0.0/Box']))),
    componentSettings: vi.fn(() => Promise.resolve([
      {
        id: '@mosetta/ui@1.0.0/Box',
        reference: { namespace: '@mosetta/ui', name: 'Box', type: 'component', version: '1.0.0' },
        settings: {
          type: 'object',
          properties: { title: { type: 'string' } },
        },
      },
    ])),
    ...overrides,
  } as unknown as CatalogService;
}

function makeMutations(overrides: Partial<IContentMutationPort> = {}): IContentMutationPort {
  return {
    create: vi.fn(() => Promise.resolve({ ok: true as const, draftId: 'draft1', target: TARGET })),
    fork: vi.fn(() => Promise.resolve({ ok: true as const, draftId: 'draft2' })),
    save: vi.fn(() => Promise.resolve({ ok: true as const })),
    discard: vi.fn(() => Promise.resolve({ ok: true as const })),
    publish: vi.fn(() => Promise.resolve({ ok: true as const, live: 2 })),
    delete: vi.fn(() => Promise.resolve({ ok: true as const })),
    move: vi.fn(() => Promise.resolve({ ok: true as const, target: { ...TARGET, accessVersion: 2 } })),
    ...overrides,
  };
}

function makeReuse(overrides: Partial<IContentReusePort> = {}): IContentReusePort {
  return {
    publishedPrefabs: vi.fn(() => Promise.resolve({
      namespace: 'site',
      prefabs: [{ name: 'card', rev: 1, doc: SAMPLE_PREFAB }],
    })),
    ...overrides,
  };
}

function makeSite(handler: (path: string, init?: RequestInit) => Promise<Response> | Response): ISiteOfCall {
  return {
    origin: 'https://site.test',
    fetch: vi.fn((path: string, init?: RequestInit) => Promise.resolve(handler(path, init))),
  };
}

function makePersonalMemory(overrides: Partial<IPersonalMemory> = {}): IPersonalMemory {
  return {
    available: true,
    listConversations: vi.fn(() => Promise.resolve([{ id: 'conv-1', title: 'Hello', updatedAt: '2026-01-01T00:00:00Z' }])),
    readConversation: vi.fn(() => Promise.resolve({ id: 'conv-1', title: 'Hello', updatedAt: '2026-01-01T00:00:00Z', state: { items: [], history: [] } })),
    keepConversation: vi.fn(() => Promise.resolve({ ok: true as const, id: 'conv-1', conversations: [] })),
    removeConversation: vi.fn(() => Promise.resolve([])),
    takeTask: vi.fn(() => Promise.resolve({ prompt: 'Build landing', createdAt: '2026-01-01T00:00:00Z' })),
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ============================================================================
// 1. contentMutationActions.ts (8 actions)
// ============================================================================

describe('contentMutationActions contracts', () => {
  it('@action:editor.content.create-page validates, authorizes, executes, and maps mutation errors', async () => {
    const mutations = makeMutations();
    const action = new CreatePageAction(mutations);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ name: 'home', page: SAMPLE_PAGE, scopeId: 'common' }).success).toBe(true);
    expect(schema.safeParse({ name: 'Bad Name!', page: SAMPLE_PAGE, scopeId: '' }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: { name: 'home', page: SAMPLE_PAGE, scopeId: 'common' }, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeForeignCaller(), request: makeRequest(), input: { name: 'home', page: SAMPLE_PAGE, scopeId: 'common' }, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: { name: 'home', page: SAMPLE_PAGE, scopeId: 'common' }, block: null })).toBe(true);

    const ok = await action.action({ input: { name: 'home', page: SAMPLE_PAGE, scopeId: 'common' }, block: null });
    expect(ok).toMatchObject({ ok: true, draftId: 'draft1', target: TARGET });

    const failing = new CreatePageAction(makeMutations({
      create: vi.fn(() => Promise.resolve({ ok: false as const, code: 'ALREADY_EXISTS', message: 'Page exists' })),
    }));
    failing.createSchema({ builder: z });
    const err = await failing.action({ input: { name: 'home', page: SAMPLE_PAGE, scopeId: 'common' }, block: null });
    expect(err).toMatchObject({ ok: false, code: 'ALREADY_EXISTS' });
  });

  it('@action:editor.content.save-page-draft validates, authorizes, saves with warnings, and handles errors', async () => {
    const action = new SavePageDraftAction(makeMutations(), makeCatalog());
    const schema = action.createSchema({ builder: z });
    const valid = { target: TARGET, name: 'home', draftId: 'draft1', page: SAMPLE_PAGE };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, draftId: '' }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    const ok = await action.action({ input: valid, block: null });
    expect(ok).toMatchObject({ ok: true, warnings: [] });

    const failing = new SavePageDraftAction(
      makeMutations({ save: vi.fn(() => Promise.resolve({ ok: false as const, code: 'CONFLICT', message: 'Stale' })) }),
      makeCatalog(),
    );
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'CONFLICT' });
  });

  it('@action:editor.content.create-page-draft validates, authorizes, forks revision, and handles errors', async () => {
    const action = new CreatePageDraftAction(makeMutations());
    const schema = action.createSchema({ builder: z });
    const valid = { target: TARGET, name: 'home', fromRev: 1 };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ target: TARGET, name: 'home', fromRev: -1 }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, draftId: 'draft2', target: TARGET });

    const failing = new CreatePageDraftAction(makeMutations({
      fork: vi.fn(() => Promise.resolve({ ok: false as const, code: 'NOT_FOUND', message: 'Missing rev' })),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('@action:editor.content.fork-page-draft validates, authorizes, forks document, and handles errors', async () => {
    const action = new ForkPageDraftAction(makeMutations());
    const schema = action.createSchema({ builder: z });
    const valid = { target: TARGET, name: 'home', page: SAMPLE_PAGE };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ target: TARGET, name: '', page: SAMPLE_PAGE }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, draftId: 'draft2', target: TARGET });

    const failing = new ForkPageDraftAction(makeMutations({
      fork: vi.fn(() => Promise.resolve({ ok: false as const, code: 'FORBIDDEN', message: 'Denied' })),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });

  it('@action:editor.content.publish-page validates, authorizes, publishes draft, and handles errors', async () => {
    const action = new PublishPageAction(makeMutations());
    const schema = action.createSchema({ builder: z });
    const valid = { target: TARGET, name: 'home', draftId: 'draft1', title: 'v2' };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, title: 'x'.repeat(81) }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, live: 2 });

    const failing = new PublishPageAction(makeMutations({
      publish: vi.fn(() => Promise.resolve({ ok: false as const, code: 'PUBLISH_VALIDATION', message: 'Invalid refs' })),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'PUBLISH_VALIDATION' });
  });

  it('@action:editor.content.discard-page-draft validates, authorizes, discards draft, and handles errors', async () => {
    const action = new DiscardPageDraftAction(makeMutations());
    const schema = action.createSchema({ builder: z });
    const valid = { target: TARGET, name: 'home', draftId: 'draft1' };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, target: { resourceId: '', incarnation: 'i', accessVersion: 0 } }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true });

    const failing = new DiscardPageDraftAction(makeMutations({
      discard: vi.fn(() => Promise.resolve({ ok: false as const, code: 'NO_DRAFT', message: 'Missing draft' })),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'NO_DRAFT' });
  });

  it('@action:editor.content.delete-page validates, authorizes, deletes page, and handles errors', async () => {
    const action = new DeletePageAction(makeMutations());
    const schema = action.createSchema({ builder: z });
    const valid = { target: TARGET, name: 'home' };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ target: TARGET, name: '123-invalid' }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true });

    const failing = new DeletePageAction(makeMutations({
      delete: vi.fn(() => Promise.resolve({ ok: false as const, code: 'LOCKED', message: 'Locked' })),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'LOCKED' });
  });

  it('@action:editor.content.move-page validates, authorizes, moves page, and handles errors', async () => {
    const action = new MovePageAction(makeMutations());
    const schema = action.createSchema({ builder: z });
    const valid = { target: TARGET, name: 'home', scopeId: 'blog', newName: 'blogHome' };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, scopeId: '' }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, target: { ...TARGET, accessVersion: 2 } });

    const failing = new MovePageAction(makeMutations({
      move: vi.fn(() => Promise.resolve({ ok: false as const, code: 'FORBIDDEN', message: 'Cannot move' })),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });
});

// ============================================================================
// 2. contentReadActions.ts (10 actions)
// ============================================================================

describe('contentReadActions contracts', () => {
  it('@action:editor.content.list-pages validates, authorizes, lists readable pages, and handles errors', async () => {
    const transport = makeTransport(makeStandardStore());
    const content = new ContentRepository(transport);
    const action = new ListPagesAction(content, transport);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ kind: 'pages', scopeId: 'common' }).success).toBe(true);
    expect(schema.safeParse({ scopeId: 'bad scope!' }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: {}, block: null })).toBe(true);

    const ok = await action.action({ input: { kind: 'pages' }, block: null });
    expect(ok).toMatchObject({ ok: true });
    if (ok.ok) expect(ok.pages.map((p) => p.name)).toEqual(['home']);

    const errTransport = makeTransport();
    (errTransport.read as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new ContentError('BAD_READ', 'Boom'));
    const failing = new ListPagesAction(new ContentRepository(errTransport), errTransport);
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: {}, block: null })).toMatchObject({ ok: false, code: 'BAD_READ' });
  });

  it('@action:editor.content.load-page validates, authorizes, loads published page, and handles missing page', async () => {
    const transport = makeTransport(makeStandardStore());
    const content = new ContentRepository(transport);
    const action = new LoadPageAction(content, transport);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ name: 'home', rev: 1 }).success).toBe(true);
    expect(schema.safeParse({ name: 'home', rev: 0 }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: { name: 'home' }, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: { name: 'home' }, block: null })).toBe(true);

    const ok = await action.action({ input: { name: 'home', rev: 1 }, block: null });
    expect(ok).toMatchObject({ ok: true, page: { name: 'home', rev: 1 } });

    const missing = await action.action({ input: { name: 'absent' }, block: null });
    expect(missing).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('@action:editor.content.load-page-draft validates, authorizes, loads draft, and handles missing draft', async () => {
    const transport = makeTransport(makeStandardStore());
    const content = new ContentRepository(transport);
    const action = new LoadPageDraftAction(content, transport);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ name: 'home', draftId: 'draft1' }).success).toBe(true);
    expect(schema.safeParse({ name: 'home', draftId: '' }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: { name: 'home', draftId: 'draft1' }, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: { name: 'home', draftId: 'draft1' }, block: null })).toBe(true);

    const ok = await action.action({ input: { name: 'home', draftId: 'draft1' }, block: null });
    expect(ok).toMatchObject({ ok: true, draft: { name: 'home', id: 'draft1' } });

    const missing = await action.action({ input: { name: 'home', draftId: 'nope' }, block: null });
    expect(missing).toMatchObject({ ok: false, code: 'NO_DRAFT' });
  });

  it('@action:editor.content.published-prefabs validates, authorizes, lists prefabs, and handles errors', async () => {
    const content = new ContentRepository(makeTransport(makeStandardStore()));
    const action = new PublishedPrefabsAction(content, makeReuse());
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse('not-an-object').success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: {}, block: null })).toBe(true);

    const ok = await action.action({ input: {}, block: null });
    expect(ok).toMatchObject({ ok: true, namespace: 'site' });

    const failing = new PublishedPrefabsAction(content, makeReuse({
      publishedPrefabs: vi.fn(() => Promise.reject(new ContentError('REUSE_FAIL', 'Unavailable'))),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: {}, block: null })).toMatchObject({ ok: false, code: 'REUSE_FAIL' });
  });

  it('@action:editor.content.prefab-trees validates, authorizes, returns prefab trees, and handles errors', async () => {
    const content = new ContentRepository(makeTransport(makeStandardStore()));
    const action = new PrefabTreesAction(content, makeReuse());
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ names: ['card'] }).success).toBe(true);
    expect(schema.safeParse({ names: ['Invalid Name!'] }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: { names: ['card'] }, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: { names: ['card'] }, block: null })).toBe(true);

    const ok = await action.action({ input: { names: ['card'] }, block: null });
    expect(ok).toMatchObject({ ok: true, prefabs: [{ name: 'card', rev: 1 }] });

    const failing = new PrefabTreesAction(content, makeReuse({
      publishedPrefabs: vi.fn(() => Promise.reject(new ContentTransportError(409, 'Conflict'))),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: { names: ['card'] }, block: null })).toMatchObject({ ok: false, code: 'IMMUTABLE' });
  });

  it('@action:editor.content.project-config validates, authorizes, reads config, and handles fallback/errors', async () => {
    const transport = makeTransport(makeStandardStore());
    const content = new ContentRepository(transport);
    const action = new ProjectConfigAction(content, transport);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse(123).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: {}, block: null })).toBe(true);

    const ok = await action.action({ input: {}, block: null });
    expect(ok).toEqual({ ok: true, config: { siteName: 'Demo' } });

    const emptyTransport = makeTransport();
    (emptyTransport.read as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('storage offline'));
    const fallback = new ProjectConfigAction(content, emptyTransport);
    fallback.createSchema({ builder: z });
    expect(await fallback.action({ input: {}, block: null })).toEqual({ ok: true, config: {} });
  });

  it('@action:editor.content.refresh-live-site validates, requires project-wide publish, refreshes, and handles errors', async () => {
    const transport = makeTransport(makeStandardStore());
    const content = new ContentRepository(transport);
    vi.spyOn(content, 'refreshLiveSite').mockResolvedValueOnce(true);
    const action = new RefreshLiveSiteAction(content);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse(null).success).toBe(false);

    expect(await action.authorize({ caller: makeCaller(['content.publish'], 'common'), request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.publish'], '*'), request: makeRequest(), input: {}, block: null })).toBe(true);

    expect(await action.action({ input: {}, block: null })).toEqual({ ok: true, refreshed: true });

    vi.spyOn(content, 'refreshLiveSite').mockRejectedValueOnce(new ContentError('REFRESH_FAIL', 'Cannot refresh'));
    expect(await action.action({ input: {}, block: null })).toMatchObject({ ok: false, code: 'REFRESH_FAIL' });
  });

  it('@action:editor.content.list-components validates, authorizes, lists catalog entries, and handles errors', async () => {
    const content = new ContentRepository(makeTransport(makeStandardStore()));
    const action = new ListComponentsAction(content, makeCatalog());
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ types: ['component'] }).success).toBe(true);
    expect(schema.safeParse({ types: [42] }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: {}, block: null })).toBe(true);

    const ok = await action.action({ input: {}, block: null });
    expect(ok).toMatchObject({ ok: true, components: SAMPLE_CATALOG_ENTRIES });

    const failing = new ListComponentsAction(content, makeCatalog({
      entries: vi.fn(() => Promise.reject(new ContentError('CATALOG_ERR', 'Down'))),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: {}, block: null })).toMatchObject({ ok: false, code: 'CATALOG_ERR' });
  });

  it('@action:editor.content.palette-roles validates, authorizes, lists roles, and handles errors', async () => {
    const content = new ContentRepository(makeTransport(makeStandardStore()));
    const action = new PaletteRolesAction(content, makeCatalog());
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse(false).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: {}, block: null })).toBe(true);

    expect(await action.action({ input: {}, block: null })).toMatchObject({ ok: true, palettes: [{ palette: '@mosetta/editor' }] });

    const failing = new PaletteRolesAction(content, makeCatalog({
      roles: vi.fn(() => Promise.reject(new ContentError('ROLES_ERR', 'Broken'))),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: {}, block: null })).toMatchObject({ ok: false, code: 'ROLES_ERR' });
  });

  it('@action:editor.content.palette-drafts validates, authorizes, lists drafts, and handles errors', async () => {
    const content = new ContentRepository(makeTransport(makeStandardStore()));
    const action = new PaletteDraftsAction(content, makeCatalog());
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse([]).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: {}, block: null })).toBe(true);

    expect(await action.action({ input: {}, block: null })).toMatchObject({ ok: true, palettes: [{ palette: '@mosetta/ui' }] });

    const failing = new PaletteDraftsAction(content, makeCatalog({
      drafts: vi.fn(() => Promise.reject(new ContentError('DRAFTS_ERR', 'Broken'))),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: {}, block: null })).toMatchObject({ ok: false, code: 'DRAFTS_ERR' });
  });
});

// ============================================================================
// 3. contentToolsMedia.ts (6 actions)
// ============================================================================

describe('contentToolsMedia contracts', () => {
  const [
    ToolSharePreview,
    ToolMediaUploadUrl,
    ToolFinalizeMedia,
    ToolPublishMedia,
    ToolUploadMediaFromUrl,
    ToolSetSiteIcon,
  ] = CONTENT_MEDIA_TOOLS;

  it('@action:editor.tools.media.share validates, authorizes, mints preview link, and handles refusal', async () => {
    const content = new ContentRepository(makeTransport(makeStandardStore()));
    const site = makeSite(() => Response.json({ url: 'https://preview.test/p/1', expiresAt: '2026-01-02T00:00:00Z' }));
    const action = new ToolSharePreview(content, site);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ name: 'home', hours: 24 }).success).toBe(true);
    expect(schema.safeParse({ name: 'home', hours: 999 }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: { name: 'home' }, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: { name: 'home' }, block: null })).toBe(true);

    expect(await action.action({ input: { name: 'home' }, block: null })).toMatchObject({
      ok: true,
      name: 'home',
      url: 'https://preview.test/p/1',
    });

    const refused = new ToolSharePreview(content, makeSite(() => Response.json({ error: { message: 'Forbidden' } }, { status: 403 })));
    refused.createSchema({ builder: z });
    expect(await refused.action({ input: { name: 'home' }, block: null })).toMatchObject({ ok: false, code: 'BAD_EDIT' });
  });

  it('@action:editor.tools.media.place validates, authorizes target scope, requests upload slot, and handles refusal', async () => {
    const content = new ContentRepository(makeTransport(makeStandardStore()));
    const site = makeSite(() => Response.json({ ticket: TICKET_HEX, upload: { method: 'PUT', url: 'https://upload.test/obj' } }));
    const action = new ToolMediaUploadUrl(content, site);
    const schema = action.createSchema({ builder: z });
    const valid = { scopeId: 'common', name: 'hero.png', type: 'image/png', size: 1024, sha256: SHA256_HEX };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, sha256: 'not-hex' }).success).toBe(false);

    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.edit']), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, ticket: TICKET_HEX });

    const refused = new ToolMediaUploadUrl(content, makeSite(() => Response.json({ error: { message: 'Too large' } }, { status: 413 })));
    refused.createSchema({ builder: z });
    expect(await refused.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'MEDIA' });
  });

  it('@action:editor.tools.media.finalize validates, authorizes caller, completes upload, and throws on refusal', async () => {
    const site = makeSite(() => Response.json({ reference: 'media://obj-1' }));
    const action = new ToolFinalizeMedia(site);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ ticket: TICKET_HEX }).success).toBe(true);
    expect(schema.safeParse({ ticket: 'short' }).success).toBe(false);

    expect(action.authorize({ caller: null, request: makeRequest(), input: { ticket: TICKET_HEX }, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(), request: makeRequest(), input: { ticket: TICKET_HEX }, block: null })).toBe(true);

    expect(await action.action({ input: { ticket: TICKET_HEX }, block: null })).toEqual({ reference: 'media://obj-1' });

    const refused = new ToolFinalizeMedia(makeSite(() => Response.json({ error: { message: 'Expired' } }, { status: 410 })));
    await expect(refused.action({ input: { ticket: TICKET_HEX }, block: null })).rejects.toThrow(ContentError);
  });

  it('@action:editor.tools.media.publish validates, authorizes caller, publishes media, and throws on refusal', async () => {
    const site = makeSite(() => Response.json({ publicUrl: 'https://cdn.test/img.png' }));
    const action = new ToolPublishMedia(site);
    const schema = action.createSchema({ builder: z });
    const valid = { resourceId: UUID_A, incarnation: UUID_B };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ resourceId: 'not-uuid', incarnation: UUID_B }).success).toBe(false);

    expect(action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toEqual({ publicUrl: 'https://cdn.test/img.png' });

    const refused = new ToolPublishMedia(makeSite(() => Response.json({ error: { message: 'Denied' } }, { status: 403 })));
    await expect(refused.action({ input: valid, block: null })).rejects.toThrow(ContentError);
  });

  it('@action:editor.tools.media.copy validates, authorizes, copies remote image, and maps download errors', async () => {
    const content = new ContentRepository(makeTransport(makeStandardStore()));
    const site = makeSite((path) => {
      if (path.includes('upload')) return Response.json({ ticket: TICKET_HEX, upload: { method: 'PUT', url: 'https://staging.test/put', headers: {} } });
      return Response.json({ reference: 'media://copied-1' });
    });
    const fetchMock = vi.fn((url: string) => {
      if (url === 'https://example.com/pic.png') {
        return Promise.resolve(new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'image/png' } }));
      }
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const action = new ToolUploadMediaFromUrl(content, site);
    const schema = action.createSchema({ builder: z });
    const valid = { scopeId: 'common', source: 'https://example.com/pic.png', name: 'pic.png' };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ scopeId: 'common', source: 'ftp://bad' }).success).toBe(false);

    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.edit']), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, reference: 'media://copied-1', type: 'image/png', size: 4 });

    fetchMock.mockResolvedValueOnce(new Response('not found', { status: 404 }));
    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'MEDIA' });
  });

  it('@action:editor.tools.media.set-site-icon validates, authorizes common edit, sets icon, and maps 400 error', async () => {
    const content = new ContentRepository(makeTransport(makeStandardStore()));
    const site = makeSite(() => Response.json({ icon: '/favicon.ico?i=abcdef012345' }));
    const action = new ToolSetSiteIcon(content, site);
    const schema = action.createSchema({ builder: z });
    const valid = { svg: '<svg viewBox="0 0 64 64"></svg>' };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ remove: 'yes' }).success).toBe(false);

    expect(await action.authorize({ caller: makeCaller(['content.edit'], 'blog'), request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.edit'], 'common'), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toEqual({ ok: true, icon: '/favicon.ico?i=abcdef012345' });

    const bad = new ToolSetSiteIcon(content, makeSite(() => Response.json({ error: { message: 'Bad SVG' } }, { status: 400 })));
    bad.createSchema({ builder: z });
    expect(await bad.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'MEDIA' });
  });
});

// ============================================================================
// 4. contentToolsRead.ts (7 actions)
// ============================================================================

describe('contentToolsRead contracts', () => {
  const [
    ToolPublishedPrefabs,
    ToolListScopes,
    ToolListPages,
    ToolReadPage,
    ToolReadNode,
    ToolListBlocks,
    ToolDescribeBlock,
  ] = CONTENT_READ_TOOLS;

  it('@action:editor.tools.read.scopes validates, authorizes, reads host scopes, and handles missing capability', async () => {
    const site = makeSite((path) => {
      if (path === '/__mosetta__/project') return Response.json({ capabilities: { scopes: '/__mosetta__/scopes' } });
      return Response.json({ scopes: [{ id: 'common', name: 'Common' }] });
    });
    const action = new ToolListScopes(site);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse(42).success).toBe(false);

    expect(action.authorize({ caller: null, request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(), request: makeRequest(), input: {}, block: null })).toBe(true);

    expect(await action.action()).toMatchObject({ ok: true, scopes: [{ id: 'common', name: 'Common' }] });

    const unsupported = new ToolListScopes(makeSite(() => Response.json({ capabilities: {} })));
    expect(await unsupported.action()).toMatchObject({ ok: false, code: 'SCOPES' });
  });

  it('@action:editor.tools.read.list validates, authorizes, lists pages, and maps transport errors', async () => {
    const transport = makeTransport(makeStandardStore());
    const content = new ContentRepository(transport);
    const action = new ToolListPages(content, transport);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ kind: 'pages', scopeId: 'common' }).success).toBe(true);
    expect(schema.safeParse({ scopeId: 'bad scope' }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: {}, block: null })).toBe(true);

    const ok = await action.action({ input: { kind: 'pages' }, block: null });
    expect(ok).toMatchObject({ ok: true, pages: [{ name: 'home', route: '/' }] });

    const errTransport = makeTransport() as IContentTransport & { listManaged: ReturnType<typeof vi.fn> };
    errTransport.listManaged.mockRejectedValueOnce(new ContentError('LIST_ERR', 'Failed'));
    const failing = new ToolListPages(new ContentRepository(errTransport), errTransport);
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: {}, block: null })).toMatchObject({ ok: false, code: 'LIST_ERR' });
  });

  it('@action:editor.tools.read.read validates, authorizes, reads page outline/full, and handles missing page', async () => {
    const transport = makeTransport(makeStandardStore());
    const content = new ContentRepository(transport);
    const action = new ToolReadPage(content, transport);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ name: 'home', format: 'outline' }).success).toBe(true);
    expect(schema.safeParse({ name: 'home', format: 'xml' }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: { name: 'home' }, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: { name: 'home' }, block: null })).toBe(true);

    const ok = await action.action({ input: { name: 'home', format: 'full' }, block: null });
    expect(ok).toMatchObject({ ok: true, page: SAMPLE_PAGE });

    const missing = await action.action({ input: { name: 'absent' }, block: null });
    expect(missing).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('@action:editor.tools.read.node validates, authorizes, reads a block branch, and handles missing node', async () => {
    const transport = makeTransport(makeStandardStore());
    const content = new ContentRepository(transport);
    const action = new ToolReadNode(content, transport);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ name: 'home', node: 'hero' }).success).toBe(true);
    expect(schema.safeParse({ name: 'home', node: '' }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: { name: 'home', node: 'hero' }, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: { name: 'home', node: 'hero' }, block: null })).toBe(true);

    const ok = await action.action({ input: { name: 'home', node: 'hero' }, block: null });
    expect(ok).toMatchObject({ ok: true, node: { id: 'hero' } });

    const missing = await action.action({ input: { name: 'home', node: 'missingNode' }, block: null });
    expect(missing).toMatchObject({ ok: false, code: 'BAD_EDIT' });
  });

  it('@action:editor.tools.read.blocks validates, authorizes, lists blocks and roots, and handles errors', async () => {
    const content = new ContentRepository(makeTransport(makeStandardStore()));
    const action = new ToolListBlocks(content, makeCatalog());
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse('invalid').success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: {}, block: null })).toBe(true);

    const ok = await action.action({ input: {}, block: null });
    expect(ok).toMatchObject({ ok: true, roots: ['@mosetta/ui@1.0.0/Page'], blocks: [{ reference: '@mosetta/ui@1.0.0/Box' }] });

    const failing = new ToolListBlocks(content, makeCatalog({
      entries: vi.fn(() => Promise.reject(new ContentError('CATALOG_ERR', 'Offline'))),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: {}, block: null })).toMatchObject({ ok: false, code: 'CATALOG_ERR' });
  });

  it('@action:editor.tools.read.describe validates, authorizes, describes block settings, and handles unknown block', async () => {
    const content = new ContentRepository(makeTransport(makeStandardStore()));
    const action = new ToolDescribeBlock(content, makeCatalog());
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ reference: '@mosetta/ui@1.0.0/Box' }).success).toBe(true);
    expect(schema.safeParse({ reference: 'ab' }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: { reference: '@mosetta/ui@1.0.0/Box' }, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: { reference: '@mosetta/ui@1.0.0/Box' }, block: null })).toBe(true);

    const ok = await action.action({ input: { reference: '@mosetta/ui/Box' }, block: null });
    expect(ok).toMatchObject({ ok: true, reference: '@mosetta/ui@1.0.0/Box' });

    const unknown = await action.action({ input: { reference: '@mosetta/ui@1.0.0/Unknown' }, block: null });
    expect(unknown).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('@action:editor.tools.read.published-prefabs validates, authorizes, returns prefabs, and handles errors', async () => {
    const content = new ContentRepository(makeTransport(makeStandardStore()));
    const action = new ToolPublishedPrefabs(content, makeReuse());
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ names: ['card'] }).success).toBe(true);
    expect(schema.safeParse({ names: ['bad name!'] }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: {}, block: null })).toBe(true);

    const ok = await action.action({ input: { names: ['card'] }, block: null });
    expect(ok).toMatchObject({ ok: true, namespace: 'site' });

    const failing = new ToolPublishedPrefabs(content, makeReuse({
      publishedPrefabs: vi.fn(() => Promise.reject(new ContentError('REUSE_ERR', 'Failed'))),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: {}, block: null })).toMatchObject({ ok: false, code: 'REUSE_ERR' });
  });
});

// ============================================================================
// 5. contentToolsResources.ts (4 actions)
// ============================================================================

describe('contentToolsResources contracts', () => {
  const [ToolDeleteResource, ToolMoveResource, ToolCreatePage, ToolCreatePrefab] = CONTENT_RESOURCE_TOOLS;

  it('@action:editor.tools.resources.create-page validates, authorizes, creates page draft, and handles errors', async () => {
    const action = new ToolCreatePage(makeMutations(), makeCatalog());
    const schema = action.createSchema({ builder: z });
    const valid = { scopeId: 'common', name: 'about', route: '/about', title: 'About' };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, route: 'no-leading-slash' }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, name: 'about', draftId: 'draft1', seq: 1 });

    const failing = new ToolCreatePage(
      makeMutations({ create: vi.fn(() => Promise.resolve({ ok: false as const, code: 'ALREADY_EXISTS', message: 'Dup' })) }),
      makeCatalog(),
    );
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'ALREADY_EXISTS' });
  });

  it('@action:editor.tools.resources.prefab validates, authorizes, creates prefab, and rejects nested prefab', async () => {
    const action = new ToolCreatePrefab(makeMutations(), makeCatalog());
    const schema = action.createSchema({ builder: z });
    const valid = {
      scopeId: 'common',
      name: 'heroCard',
      children: [{ id: 'box1', reference: '@mosetta/ui@1.0.0/Box', settings: { title: 'Hi' } }],
    };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ scopeId: '', name: 'heroCard', children: [] }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, name: 'heroCard', draftId: 'draft1', seq: 1 });

    const badBlock = await action.action({
      input: { scopeId: 'common', name: 'badCard', children: [{ id: 'x', reference: 'prefab:other' }] },
      block: null,
    });
    expect(badBlock).toMatchObject({ ok: false, code: 'BAD_EDIT' });
  });

  it('@action:editor.tools.resources.delete-resource validates, authorizes, deletes resource, and handles errors', async () => {
    const action = new ToolDeleteResource(makeMutations());
    const schema = action.createSchema({ builder: z });
    const valid = { name: 'home', target: TARGET };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ name: 'home', target: {} }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, deleted: true, target: TARGET });

    const failing = new ToolDeleteResource(makeMutations({
      delete: vi.fn(() => Promise.resolve({ ok: false as const, code: 'FORBIDDEN', message: 'Denied' })),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });

  it('@action:editor.tools.resources.move-resource validates, authorizes, moves resource, and handles errors', async () => {
    const action = new ToolMoveResource(makeMutations());
    const schema = action.createSchema({ builder: z });
    const valid = { name: 'home', target: TARGET, scopeId: 'blog', newName: 'blogHome' };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, scopeId: '' }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, target: { ...TARGET, accessVersion: 2 } });

    const failing = new ToolMoveResource(makeMutations({
      move: vi.fn(() => Promise.resolve({ ok: false as const, code: 'CONFLICT', message: 'Stale target' })),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'CONFLICT' });
  });
});

// ============================================================================
// 6. contentToolsWrite.ts (5 actions)
// ============================================================================

describe('contentToolsWrite contracts', () => {
  const [ToolCreateDraft, ToolEditDraft, ToolPublishPage, ToolDiscardDraft, ToolSaveDraft] = CONTENT_WRITE_TOOLS;

  it('@action:editor.tools.write.create-draft validates, authorizes, forks draft, and handles errors', async () => {
    const action = new ToolCreateDraft(makeMutations());
    const schema = action.createSchema({ builder: z });
    const valid = { target: TARGET, name: 'home', fromRev: 1 };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ target: TARGET, name: 'home', fromRev: 0 }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, name: 'home', draftId: 'draft2' });

    const failing = new ToolCreateDraft(makeMutations({
      fork: vi.fn(() => Promise.resolve({ ok: false as const, code: 'NOT_FOUND', message: 'Missing' })),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('@action:editor.tools.write.edit validates, authorizes, applies edits, and rejects stale seq', async () => {
    const store = makeStandardStore();
    store['pages/home/page.json'] = {
      scopeId: 'common',
      accessVersion: 1,
      resourceId: TARGET.resourceId,
      incarnation: TARGET.incarnation,
      live: 1,
      versions: { 1: { at: '2026-01-01T00:00:00Z' } },
    };
    const transport = makeTransport(store);
    const action = new ToolEditDraft(makeMutations(), transport, makeCatalog());
    const schema = action.createSchema({ builder: z });
    const valid = {
      target: TARGET,
      name: 'home',
      draftId: 'draft1',
      seq: 1,
      ops: [{ op: 'set', node: 'hero', path: ['title'], value: 'Updated' }],
    };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, ops: [] }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, name: 'home', draftId: 'draft1', seq: 2 });

    const stale = await action.action({ input: { ...valid, seq: 99 }, block: null });
    expect(stale).toMatchObject({ ok: false, code: 'CONFLICT' });
  });

  it('@action:editor.tools.write.publish validates, authorizes, publishes draft, and handles errors', async () => {
    const action = new ToolPublishPage(makeMutations());
    const schema = action.createSchema({ builder: z });
    const valid = { target: TARGET, name: 'home', draftId: 'draft1', title: 'Release' };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, title: 'x'.repeat(81) }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, live: 2, target: TARGET });

    const failing = new ToolPublishPage(makeMutations({
      publish: vi.fn(() => Promise.resolve({ ok: false as const, code: 'PUBLISH_VALIDATION', message: 'Bad' })),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'PUBLISH_VALIDATION' });
  });

  it('@action:editor.tools.write.discard validates, authorizes, discards draft, and handles errors', async () => {
    const action = new ToolDiscardDraft(makeMutations());
    const schema = action.createSchema({ builder: z });
    const valid = { target: TARGET, name: 'home', draftId: 'draft1' };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, draftId: '' }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, target: TARGET, discarded: 'draft1' });

    const failing = new ToolDiscardDraft(makeMutations({
      discard: vi.fn(() => Promise.resolve({ ok: false as const, code: 'NO_DRAFT', message: 'Gone' })),
    }));
    failing.createSchema({ builder: z });
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'NO_DRAFT' });
  });

  it('@action:editor.tools.write.save validates, authorizes, replaces draft, and rejects invalid page shape', async () => {
    const action = new ToolSaveDraft(makeMutations(), makeCatalog());
    const schema = action.createSchema({ builder: z });
    const valid = { target: TARGET, name: 'home', draftId: 'draft1', seq: 1, page: SAMPLE_PAGE as unknown as Record<string, unknown> };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, seq: 0 }).success).toBe(false);

    expect(await action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(await action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, name: 'home', draftId: 'draft1', seq: 2 });

    const badDoc = await action.action({ input: { ...valid, page: { broken: true } }, block: null });
    expect(badDoc).toMatchObject({ ok: false, code: 'BAD_EDIT' });
  });
});

// ============================================================================
// 7. mcp.server.ts (1 endpoint)
// ============================================================================

describe('mcp.server endpoint contract', () => {
  it('@action:editor.mcp.endpoint enforces sign-in policy, validates JSON-RPC, serves initialize, and handles unknown method', async () => {
    const outbound = { fetch: vi.fn(() => Promise.resolve(Response.json({ tools: [] }))) };
    const endpointHeader = btoa(JSON.stringify({
      address: 'mcp',
      pattern: '/mcp',
      handler: 'mcp',
      settings: { title: 'Demo MCP', signIn: 'required' },
    }));

    const unauthReq = new Request('https://site.test/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [ENDPOINT_HEADER]: endpointHeader,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    const unauthRes = await mcpServer.fetch(unauthReq, { CALLER_OUTBOUND: outbound });
    expect(unauthRes.status).toBe(401);

    const makeAuthedMcpReq = (body: string) => new Request('https://site.test/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [IDENTITY_HEADER]: JSON.stringify(makeCaller()),
        [ENDPOINT_HEADER]: endpointHeader,
      },
      body,
    });

    const badJsonRes = await mcpServer.fetch(makeAuthedMcpReq('{not-json'), { CALLER_OUTBOUND: outbound });
    expect(badJsonRes.status).toBe(400);

    const initRes = await mcpServer.fetch(
      makeAuthedMcpReq(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })),
      { CALLER_OUTBOUND: outbound },
    );
    expect(initRes.status).toBe(200);
    expect(await initRes.json()).toMatchObject({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'Demo MCP' } } });

    const unknownMethodRes = await mcpServer.fetch(
      makeAuthedMcpReq(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'nonexistent/method', params: {} })),
      { CALLER_OUTBOUND: outbound },
    );
    expect(unknownMethodRes.status).toBe(200);
    expect(await unknownMethodRes.json()).toMatchObject({ jsonrpc: '2.0', id: 2, error: { code: -32601 } });
  });
});

// ============================================================================
// 8. personalMemoryActions.ts (5 actions)
// ============================================================================

describe('personalMemoryActions contracts', () => {
  const [
    ListConversationsAction,
    ReadConversationAction,
    KeepConversationAction,
    RemoveConversationAction,
    TakeTaskAction,
  ] = PERSONAL_MEMORY_ACTIONS;

  it('@action:editor.memory.personal.list-conversations validates, authorizes session, lists, and propagates errors', async () => {
    const action = new ListConversationsAction(makePersonalMemory());
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse('bad').success).toBe(false);

    expect(action.authorize({ caller: null, request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(), request: makeRequest(), input: {}, block: null })).toBe(true);
    expect(new ListConversationsAction(makePersonalMemory({ available: false })).authorize({ caller: makeCaller(), request: makeRequest(), input: {}, block: null })).toBe(false);

    expect(await action.action()).toMatchObject({ conversations: [{ id: 'conv-1' }] });

    const failing = new ListConversationsAction(makePersonalMemory({
      listConversations: vi.fn(() => Promise.reject(new Error('Storage down'))),
    }));
    await expect(failing.action()).rejects.toThrow('Storage down');
  });

  it('@action:editor.memory.personal.read-conversation validates, authorizes, reads conversation, and propagates errors', async () => {
    const action = new ReadConversationAction(makePersonalMemory());
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ id: 'conv-12345' }).success).toBe(true);
    expect(schema.safeParse({ id: 'bad id with spaces!' }).success).toBe(false);

    expect(action.authorize({ caller: null, request: makeRequest(), input: { id: 'conv-12345' }, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(), request: makeRequest(), input: { id: 'conv-12345' }, block: null })).toBe(true);

    expect(await action.action({ input: { id: 'conv-12345' }, block: null })).toMatchObject({ conversation: { id: 'conv-1' } });

    const failing = new ReadConversationAction(makePersonalMemory({
      readConversation: vi.fn(() => Promise.reject(new Error('Read failed'))),
    }));
    await expect(failing.action({ input: { id: 'conv-12345' }, block: null })).rejects.toThrow('Read failed');
  });

  it('@action:editor.memory.personal.keep-conversation validates, authorizes, keeps state, and rejects oversized payload', async () => {
    const action = new KeepConversationAction(makePersonalMemory());
    const schema = action.createSchema({ builder: z });
    const valid = { id: 'conv-12345', title: 'Chat', state: { items: [], history: [] } };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, title: 'x'.repeat(1001) }).success).toBe(false);

    expect(action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, id: 'conv-1' });

    const oversized = { id: 'conv-12345', title: 'Huge', state: { items: ['a'.repeat(CONVERSATION_MAX + 10)], history: [] } };
    expect(await action.action({ input: oversized, block: null })).toMatchObject({ ok: false, code: 'TOO_LARGE' });
  });

  it('@action:editor.memory.personal.remove-conversation validates, authorizes, removes conversation, and propagates errors', async () => {
    const action = new RemoveConversationAction(makePersonalMemory());
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ id: 'conv-12345' }).success).toBe(true);
    expect(schema.safeParse({ id: '' }).success).toBe(false);

    expect(action.authorize({ caller: null, request: makeRequest(), input: { id: 'conv-12345' }, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(), request: makeRequest(), input: { id: 'conv-12345' }, block: null })).toBe(true);

    expect(await action.action({ input: { id: 'conv-12345' }, block: null })).toEqual({ conversations: [] });

    const failing = new RemoveConversationAction(makePersonalMemory({
      removeConversation: vi.fn(() => Promise.reject(new Error('Delete failed'))),
    }));
    await expect(failing.action({ input: { id: 'conv-12345' }, block: null })).rejects.toThrow('Delete failed');
  });

  it('@action:editor.memory.personal.take-task validates, authorizes, claims task, and propagates errors', async () => {
    const action = new TakeTaskAction(makePersonalMemory());
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse(123).success).toBe(false);

    expect(action.authorize({ caller: null, request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(), request: makeRequest(), input: {}, block: null })).toBe(true);

    expect(await action.action()).toMatchObject({ task: { prompt: 'Build landing' } });

    const failing = new TakeTaskAction(makePersonalMemory({
      takeTask: vi.fn(() => Promise.reject(new Error('Task error'))),
    }));
    await expect(failing.action()).rejects.toThrow('Task error');
  });
});

// ============================================================================
// 9. projectMemoryActions.ts (9 actions)
// ============================================================================

describe('projectMemoryActions contracts', () => {
  const [
    ReadNotesAction,
    CreateNotesAction,
    WriteNotesAction,
    ToolEditNotesAction,
    ListResourcesAction,
    LinkResourceAction,
    UnlinkResourceAction,
    ReadJournalAction,
    AddJournalAction,
    ReadHomeMemoryAction,
  ] = PROJECT_MEMORY_ACTIONS;

  it('@action:editor.memory.project.read-notes validates, authorizes content.read, reads notes, and propagates Root errors', async () => {
    const site = makeSite(() => Response.json({ notes: { text: 'Notes', rev: 1, target: MEM_TARGET } }));
    const action = new ReadNotesAction(site);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ extra: true }).success).toBe(false);

    expect(action.authorize({ caller: makeCaller(['content.edit']), request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: {}, block: null })).toBe(true);

    expect(await action.action()).toMatchObject({ notes: { text: 'Notes', rev: 1 } });

    const failing = new ReadNotesAction(makeSite(() => Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })));
    await expect(failing.action()).rejects.toThrow();
  });

  it('@action:editor.memory.project.create-notes validates, authorizes, creates notes, and handles Root refusal', async () => {
    const site = makeSite(() => Response.json({ ok: true, target: MEM_TARGET, rev: 1 }));
    const action = new CreateNotesAction(site);
    const schema = action.createSchema({ builder: z });
    const valid = { scopeId: 'common', text: 'Initial notes' };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ scopeId: '', text: 'x' }).success).toBe(false);

    expect(action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, rev: 1 });

    const failing = new CreateNotesAction(makeSite(() => Response.json({ ok: false, code: 'ALREADY_EXISTS', message: 'Exists' })));
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'ALREADY_EXISTS' });
  });

  it('@action:editor.memory.project.write-notes validates, authorizes, writes/creates notes, and rejects invalid scope/rev combo', async () => {
    const site = makeSite(() => Response.json({ ok: true, target: MEM_TARGET, rev: 2 }));
    const action = new WriteNotesAction(site);
    const schema = action.createSchema({ builder: z });
    const valid = { target: MEM_TARGET, text: 'Updated', rev: 1 };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ target: MEM_TARGET, text: 'x', rev: -1 }).success).toBe(false);

    expect(action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, rev: 2 });

    expect(await action.action({ input: { target: null, text: 'No scope', rev: 0 }, block: null })).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT',
    });
    expect(await action.action({ input: { target: MEM_TARGET, scopeId: 'blog', text: 'Bad', rev: 1 }, block: null })).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT',
    });
  });

  it('@action:editor.memory.project.edit-notes validates, authorizes, edits notes, and handles Root errors', async () => {
    const site = makeSite(() => Response.json({ ok: true, target: MEM_TARGET, rev: 3 }));
    const action = new ToolEditNotesAction(site);
    const schema = action.createSchema({ builder: z });
    const valid = { target: MEM_TARGET, append: '\nMore' };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ target: MEM_TARGET, edits: [] }).success).toBe(false);

    expect(action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true, rev: 3 });

    const failing = new ToolEditNotesAction(makeSite(() => Response.json({ ok: false, code: 'CONFLICT', message: 'Stale' })));
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'CONFLICT' });
  });

  it('@action:editor.memory.project.list-resources validates, authorizes content.read, lists resources, and propagates errors', async () => {
    const site = makeSite(() => Response.json({ resources: [{ id: 'r1', kind: 'web', url: 'https://mosetta.org' }] }));
    const action = new ListResourcesAction(site);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ extra: 1 }).success).toBe(false);

    expect(action.authorize({ caller: makeCaller(['content.edit']), request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: {}, block: null })).toBe(true);

    expect(await action.action()).toMatchObject({ resources: [{ id: 'r1' }] });

    const failing = new ListResourcesAction(makeSite(() => Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })));
    await expect(failing.action()).rejects.toThrow();
  });

  it('@action:editor.memory.project.link-resource validates, authorizes, links resource, and handles refusal', async () => {
    const site = makeSite(() => Response.json({ ok: true, target: MEM_TARGET }));
    const action = new LinkResourceAction(site);
    const schema = action.createSchema({ builder: z });
    const valid = { scopeId: 'common', link: { kind: 'web' as const, url: 'https://mosetta.org' } };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ scopeId: 'common', link: { kind: 'web', url: '' } }).success).toBe(false);

    expect(action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true });

    const failing = new LinkResourceAction(makeSite(() => Response.json({ ok: false, code: 'FORBIDDEN', message: 'No edit' })));
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });

  it('@action:editor.memory.project.unlink-resource validates, authorizes, unlinks resource, and handles refusal', async () => {
    const site = makeSite(() => Response.json({ ok: true }));
    const action = new UnlinkResourceAction(site);
    const schema = action.createSchema({ builder: z });
    const valid = { target: MEM_TARGET };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ target: { resourceId: '', incarnation: '', accessVersion: 0 } }).success).toBe(false);

    expect(action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true });

    const failing = new UnlinkResourceAction(makeSite(() => Response.json({ ok: false, code: 'NOT_FOUND', message: 'Gone' })));
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('@action:editor.memory.project.read-journal validates, authorizes content.read, reads entries, and propagates errors', async () => {
    const site = makeSite(() => Response.json({ entries: [{ id: 'j1', source: 'editor', action: 'publish', summary: 'Published' }] }));
    const action = new ReadJournalAction(site);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({ limit: 20 }).success).toBe(true);
    expect(schema.safeParse({ limit: 500 }).success).toBe(false);

    expect(action.authorize({ caller: makeCaller(['content.edit']), request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: {}, block: null })).toBe(true);

    expect(await action.action({ input: { limit: 10 }, block: null })).toMatchObject({ entries: [{ id: 'j1' }] });

    const failing = new ReadJournalAction(makeSite(() => Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })));
    await expect(failing.action({ input: {}, block: null })).rejects.toThrow();
  });

  it('@action:editor.memory.project.add-journal validates, authorizes, appends entry, and handles refusal', async () => {
    const site = makeSite(() => Response.json({ ok: true }));
    const action = new AddJournalAction(site);
    const schema = action.createSchema({ builder: z });
    const valid = { scopeId: 'common', source: 'editor' as const, action: 'publish', summary: 'Published home' };

    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse({ ...valid, source: 'robot' }).success).toBe(false);

    expect(action.authorize({ caller: null, request: makeRequest(), input: valid, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(), request: makeRequest(), input: valid, block: null })).toBe(true);

    expect(await action.action({ input: valid, block: null })).toMatchObject({ ok: true });

    const failing = new AddJournalAction(makeSite(() => Response.json({ ok: false, code: 'FORBIDDEN', message: 'Denied' })));
    expect(await failing.action({ input: valid, block: null })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });

  it('@action:editor.memory.project.read-home-memory validates, authorizes content.read, reads bundled home memory, and propagates Root errors', async () => {
    const site = makeSite(() => Response.json({ notes: { text: 'Home notes', rev: 1, target: MEM_TARGET }, resources: [{ id: 'r1' }], entries: [{ summary: 'j1' }] }));
    const action = new ReadHomeMemoryAction(site);
    const schema = action.createSchema({ builder: z });

    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ journalLimit: 8 }).success).toBe(true);
    expect(schema.safeParse({ journalLimit: 500 }).success).toBe(false);
    expect(schema.safeParse({ extra: true }).success).toBe(false);

    expect(action.authorize({ caller: makeCaller(['content.edit']), request: makeRequest(), input: {}, block: null })).toBe(false);
    expect(action.authorize({ caller: makeCaller(['content.read']), request: makeRequest(), input: {}, block: null })).toBe(true);

    expect(await action.action({ input: { journalLimit: 8 }, block: null })).toMatchObject({
      notes: { text: 'Home notes', rev: 1 },
      resources: [{ id: 'r1' }],
      entries: [{ summary: 'j1' }],
    });

    const failing = new ReadHomeMemoryAction(makeSite(() => Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })));
    await expect(failing.action({ input: {}, block: null })).rejects.toThrow();
  });
});
