import { describe, expect, it, vi } from 'vitest';
import { BrowserForgeClient } from '@mosetta/browser-forge';
import { AppError } from '@mosetta/core';
import { EditorRequestError } from '../src/errors';
import { AssistantChatModel, EMPTY_CHAT } from '../tiles/workbench/assistantChat';
import { AssistantTabStorage } from '../tiles/workbench/assistantTabStorage';
import { WorkbenchForgeBridge } from '../tiles/workbench/browserForgeBridge';
import { BrowserForgePacker } from '../tiles/workbench/browserForgePacker';
import { PaletteRoleActions, TakenServicesStore } from '../tiles/workbench/paletteRoles';
import { RecentDocumentsStore } from '../tiles/workbench/recent';
import { WorkspaceStorage } from '../tiles/workbench/workspaceStorage';
import { MembersRepository } from '../tiles/workbenchHome/membersRepository';
import { SitePeopleModel } from '../tiles/workbenchHome/peopleModel';
import { McpSiteToolBridge } from '../tiles/mcp/mcpSiteBridge';

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => {
      data.delete(key);
    },
    setItem: (key, value) => {
      data.set(key, String(value));
    },
  };
}

describe('edWorkbench OOP classes', () => {
  it('WorkspaceStorage clamps widths, formats tab labels, and survives denied storage', () => {
    expect(WorkspaceStorage.treeWidthOf('320')).toBe(320);
    expect(WorkspaceStorage.treeWidthOf(100)).toBeNull();
    expect(WorkspaceStorage.treeWidthOf(1400)).toBeNull();
    expect(WorkspaceStorage.tabLabelOf({ kind: 'pages', page: 'home', revision: 3 }, null)).toEqual({
      title: 'home',
      label: 'home · r3',
    });

    const localStorage = memoryStorage();
    const sessionStorage = memoryStorage();
    const store = new WorkspaceStorage({ localStorage, sessionStorage });
    store.writeFlag('flag-a', true);
    expect(store.readFlag('flag-a', false)).toBe(true);
    store.writeWidths(new Map([['pages/home', 360]]));
    expect(store.readWidths().get('pages/home')).toBe(360);
    store.rememberTabs('home__r.2');
    expect(store.readRememberedTabs()).toEqual([{ kind: 'pages', page: 'home', revision: 2 }]);
  });

  it('RecentDocumentsStore deduplicates, caps, and forgets entries cleanly', () => {
    const localStorage = memoryStorage();
    const listeners: (() => void)[] = [];
    const host = {
      localStorage,
      addEventListener: (_type: string, fn: () => void) => listeners.push(fn),
      removeEventListener: (_type: string, fn: () => void) => {
        const i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      },
      dispatchEvent: () => {
        for (const fn of listeners) fn();
        return true;
      },
    };
    let notified = 0;
    const stop = RecentDocumentsStore.subscribe(host as unknown as Window, () => {
      notified += 1;
    });
    RecentDocumentsStore.note(host as unknown as Window, { kind: 'pages', page: 'home', title: '/', at: 1 });
    RecentDocumentsStore.note(host as unknown as Window, { kind: 'prefabs', page: 'nav', title: 'nav', at: 2 });
    RecentDocumentsStore.note(host as unknown as Window, { kind: 'pages', page: 'home', title: '/home', at: 3 });
    expect(RecentDocumentsStore.read(host as unknown as Window).map((e) => `${e.kind}:${e.page}:${e.title}`)).toEqual([
      'pages:home:/home',
      'prefabs:nav:nav',
    ]);
    const removed = RecentDocumentsStore.forget(host as unknown as Window, { kind: 'prefabs', page: 'nav' });
    expect(removed?.page).toBe('nav');
    expect(notified).toBeGreaterThanOrEqual(4);
    stop();
  });

  it('AssistantChatModel handles client_tool exhaustively without mutating items', () => {
    const next = AssistantChatModel.reduce(EMPTY_CHAT, {
      type: 'client_tool',
      id: 'ct-1',
      name: 'check_code',
      args: {},
    });
    expect(next).toBe(EMPTY_CHAT);
    expect(AssistantTabStorage.taskTitleOf('https://www.example.com/about')).toBe('Moving example.com in');
    expect(AssistantTabStorage.taskTitleOf('not a url')).toBe('Moving not a url in');
    expect(AssistantTabStorage.taskTitleOf(null)).toBe('Building your site from your answers');
  });

  it('offers the local builder only during project consent without probing missing assets', async () => {
    const bridge = new WorkbenchForgeBridge();
    const support = vi.spyOn(BrowserForgeClient, 'isSupported').mockReturnValue(true);
    const project = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ forge: '/__mosetta__/forge' }))
      .mockResolvedValueOnce(Response.json({}))
      .mockRejectedValueOnce(new Error('offline'));
    try {
      for (const offered of [false, true, false, false]) {
        expect(await bridge.probe()).toBe(offered);
        expect(bridge.available).toBe(offered);
      }
      expect(project.mock.calls.map(([url]) => url)).toEqual(Array(4).fill('/__mosetta__/project'));
    } finally {
      project.mockRestore();
      support.mockRestore();
      bridge.dispose();
    }
  });

  it('leaves revision-pinned Forge calls to the server even when the browser worker is ready', async () => {
    const bridge = new WorkbenchForgeBridge();
    vi.spyOn(bridge, 'available', 'get').mockReturnValue(true);
    for (const name of ['check_code', 'build_draft']) {
      expect(await bridge.run(name, { snapshot: 7 })).toEqual({
        handled: false, reason: 'snapshot-pinned builds require the project builder',
      });
    }
  });

  it('BrowserForgePacker builds asset URLs, extracts draft args, and updates package versions', () => {
    expect(BrowserForgePacker.defaultAssets('/__mosetta__/forge/')).toEqual({
      workerUrl: '/__mosetta__/forge/assets/worker.bundle.mjs',
      esbuildWasmUrl: '/__mosetta__/forge/assets/esbuild.wasm',
      typescriptUrl: '/__mosetta__/forge/assets/typescript.esm.mjs',
      tsLibsUrl: '/__mosetta__/forge/assets/ts-libs.tgz',
    });
    expect(BrowserForgePacker.extractDraftArgs({ note: '  hello  ', channel: ' preview ' })).toEqual({
      note: 'hello',
      channel: 'preview',
    });
    expect(JSON.parse(BrowserForgePacker.withVersion('{"name":"demo","version":"0.0.1"}', '0.0.2'))).toEqual({
      name: 'demo',
      version: '0.0.2',
    });
  });

  it('PaletteRoleActions.transcribe throws EditorRequestError on palette failure', async () => {
    TakenServicesStore.reset();
    const failingFetch = vi.fn(() => Promise.resolve(Response.json({ error: { message: 'quota reached' } }, { status: 429 })));
    const transcribe = PaletteRoleActions.transcribe('/api/transcribe', failingFetch);
    const err = await transcribe(new Blob(['abc'])).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(EditorRequestError);
    expect((err as EditorRequestError).status).toBe(429);
    expect((err as EditorRequestError).message).toBe('quota reached');
  });

  it('MembersRepository surfaces structured MembersRequestError with role uses on 409', async () => {
    const repo = new MembersRepository(() => Promise.resolve(Response.json({
      error: {
        message: 'Role is still in use',
        uses: [{ kind: 'member', userId: 'u_1' }, { kind: 'role', roleId: 'r_2' }, { kind: 'invitation', invitationId: 'inv_3' }],
      },
    }, { status: 409 })));
    const caught = await repo.list('/__mosetta__/members').catch((err: unknown) => err);
    expect(AppError.isAppError(caught, 'MEMBERS_REQUEST')).toBe(true);
    expect((caught as { status: number; uses: unknown[] }).status).toBe(409);
    expect((caught as { uses: unknown[] }).uses).toEqual([
      { kind: 'member', id: 'u_1' },
      { kind: 'role', id: 'r_2' },
      { kind: 'invitation', id: 'inv_3' },
    ]);
    expect(SitePeopleModel.parse({ projectId: 'bad id!', revision: 1 })).toBeNull();
  });

  it('McpSiteToolBridge returns null on refused discovery calls and supplies content rules when no palette tools exist', async () => {
    const bridge = new McpSiteToolBridge({
      origin: 'https://demo.test',
      fetch: () => Promise.resolve(new Response('forbidden', { status: 403 })),
    });
    expect(await bridge.askJson('/__mosetta__/project')).toBeNull();
    const rules = bridge.contentRulesServer(
      { name: 'own', tools: () => Promise.resolve([{ name: 'list_pages', description: 'lists', inputSchema: { type: 'object' } }]), call: () => Promise.resolve({ content: [] }) },
      { name: 'palettes', tools: () => Promise.resolve([]), call: () => Promise.resolve({ content: [] }) },
    );
    const text = typeof rules.instructions === 'function' ? await rules.instructions() : rules.instructions;
    expect(text).toContain('This site is built of blocks');
  });
});
