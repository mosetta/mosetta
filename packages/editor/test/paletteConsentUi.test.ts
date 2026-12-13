// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTENT_COMMAND_PATH } from '@mosetta/content';
import { DI_CONTAINER_TOKEN, DiContainer } from '@mosetta/di';
import { ProvideDi } from '@mosetta/react/internal';
import { ReviewRelease } from '../tiles/content/externalPaletteReview';
import { PaletteCapabilitySettings } from '../tiles/content/paletteCapabilitySettings';
import { NativePaletteContent } from '../tiles/content/nativePaletteContent';
import { UpgradeCapabilityReview } from '../tiles/content/paletteUpgradeConsent';
import { ManagedPageControls } from '../tiles/pagesPanel/pagesPanelManaged';
import { PAGE_WORDS } from '../tiles/pagesPanel/pagesPanelModel';
import type { IPaletteCapabilitySnapshot, IPaletteReleaseOffers } from '../tiles/content/paletteConsentClient';

vi.mock('@mosetta/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@mosetta/react')>()),
  useComponent: () => ({ reference: { namespace: '@mosetta/editor', name: 'pagesPanel', version: '1.0.0' } }),
}));

vi.mock('../tiles/workbench/projectInfo', () => ({ useHostCapability: () => '/__mosetta__/distributions' }));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const palettesPath = '/__mosetta__/distributions';
const release: IPaletteReleaseOffers = {
  url: 'https://catalog.example/', palette: '@acme/blog', version: '1.2.3', integrity: 'sha256-pin',
  tiles: [{ id: '@acme/blog@1.2.3/list/component', tile: 'list' }],
  actions: [{ moduleId: '@acme/blog@1.2.3/list/server', name: 'load', required: ['content.read'], optional: ['block.settings'] }],
  pages: {
    digest: 'page-release',
    entries: [
      { kind: 'pages', name: 'blog', pattern: '/blog', nameConflict: false, routeConflict: true, serverRequired: false },
      { kind: 'prefabs', name: 'storyCard', pattern: null, nameConflict: false, routeConflict: false, serverRequired: false },
      { kind: 'pages', name: 'account', pattern: '/account', nameConflict: false, routeConflict: false, serverRequired: true },
    ],
  },
};

const policy: IPaletteCapabilitySnapshot = {
  owner: true, palette: release.palette, version: release.version, source: 'ext/ext1', revision: 1,
  reviewedVersion: release.version,
  actions: release.actions,
  capabilities: [
    { name: 'content.read', required: true, granted: true, needsConsent: false },
    { name: 'block.settings', required: false, granted: true, needsConsent: false },
  ],
};

const external = {
  id: 'ext1', url: release.url, label: null, enabled: true, allowServerActions: false,
  pin: { palette: release.palette, version: release.version, integrity: release.integrity },
};

let mounted: { host: HTMLDivElement; root: Root } | undefined;

function mount(node: ReactElement): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted = { host, root };
  act(() => root.render(node));
}

function byId<T extends HTMLElement = HTMLElement>(id: string, scope: ParentNode = document): T {
  const element = scope.querySelector<T>(`[data-test-id="${id}"]`);
  expect(element, id).not.toBeNull();
  return element!;
}

function typeIn(element: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

async function settle(effect: () => void): Promise<void> {
  await act(async () => {
    effect();
    await Promise.resolve();
  });
}

function mockPlatform(...results: unknown[]) {
  const requests: { method: string; path: string; body: Record<string, unknown> | null }[] = [];
  vi.stubGlobal('fetch', vi.fn((path: string, options: RequestInit) => {
    requests.push({ path, method: options.method ?? 'GET', body: typeof options.body === 'string' ? JSON.parse(options.body) : null });
    return Promise.resolve(Response.json(results.shift()));
  }));
  return requests;
}

afterEach(() => {
  if (mounted) {
    act(() => mounted?.root.unmount());
    mounted.host.remove();
    mounted = undefined;
  }
  vi.unstubAllGlobals();
});

describe('modular palette Workbench controls', () => {
  it('@ui:workbench.distributions.external-catalog-install connects a reviewed release, renames a conflicting page, and grants server mode only after explicit approval', async () => {
    const calls = mockPlatform({ host: external }, policy, policy, { host: { ...external, allowServerActions: true } });
    mount(createElement(ReviewRelease, { palettesPath, release, owner: true, publish: true, upgradeId: null, onBack: vi.fn() }));
    const conflict = document.querySelector<HTMLElement>('[data-name="blog"]')!;
    const serverPage = document.querySelector<HTMLElement>('[data-name="account"]')!;
    const required = document.querySelector<HTMLElement>('[data-capability="content.read"]')!;
    expect(byId<HTMLInputElement>('palette-install-content-include', conflict).checked).toBe(false);
    expect(byId<HTMLInputElement>('palette-install-content-include', serverPage).disabled).toBe(true);
    expect(byId<HTMLInputElement>('palette-capability-toggle', required).checked).toBe(true);
    act(() => byId('palette-install-content-include', conflict).click());
    expect(byId<HTMLButtonElement>('external-tile-host-install').disabled).toBe(true);
    act(() => typeIn(byId<HTMLInputElement>('palette-install-content-route', conflict), '/our-blog'));
    act(() => byId('palette-capability-toggle', required).click());
    expect(byId('palette-capability-affected', required).textContent).toContain('list.load');
    await settle(() => byId('external-tile-host-install').click());
    expect(calls).toEqual([{ method: 'POST', path: `${palettesPath}/external`, body: {
      url: release.url, palette: release.palette, version: release.version, integrity: release.integrity,
      pages: { digest: release.pages?.digest, entries: [
        { kind: 'pages', name: 'blog', pattern: '/our-blog' },
        { kind: 'prefabs', name: 'storyCard' },
      ] },
    } }]);
    await settle(() => byId('external-tile-host-approve-server').click());
    expect(calls[2].body).toEqual({ revision: 1, granted: ['block.settings'] });
    expect(calls[3].body).toEqual({ id: 'ext1', allowServerActions: true });
    expect(byId('external-tile-host-installed').textContent).toContain('Server actions are enabled');
  });

  it('@ui:workbench.distributions.capability-settings shows affected actions and uses the policy revision to revoke a required grant', async () => {
    const revoked = { ...policy, revision: 2, capabilities: policy.capabilities.map((entry) => ({ ...entry, granted: entry.name !== 'content.read' })) };
    const calls = mockPlatform({ ...policy, external }, { ...revoked, external });
    await settle(() => mount(createElement(PaletteCapabilitySettings, { palette: release.palette, version: release.version })));
    const required = document.querySelector<HTMLElement>('[data-capability="content.read"]')!;
    act(() => byId('palette-capability-toggle', required).click());
    expect(byId('palette-capability-affected', required).textContent).toContain('list.load');
    await settle(() => byId('palette-capability-save').click());
    expect(calls[1].body).toEqual({ revision: 1, granted: ['block.settings'] });
    expect(byId<HTMLInputElement>('palette-capability-toggle', required).checked).toBe(false);
  });

  it('@ui:workbench.distributions.upgrade-capability-consent offers separate owner confirmation before an upgrade can use a new required capability', () => {
    const approve = vi.fn(() => Promise.resolve());
    const snapshot = {
      ...policy, version: '2.0.0',
      capabilities: policy.capabilities.map((offer) => ({ ...offer, needsConsent: offer.required })),
    };
    mount(createElement(UpgradeCapabilityReview, {
      consent: { snapshot, selected: new Set(['content.read']), needsConsent: true, readError: null, error: null,
        saving: false, waiting: false, toggle: vi.fn(), approve, retry: vi.fn() },
      busy: false,
    }));
    expect(byId('palette-upgrade-consent').textContent).toContain('Approval required');
    act(() => byId('palette-upgrade-consent-save').click());
    expect(approve).toHaveBeenCalledOnce();
  });

  it('@ui:workbench.pages.managed-unlock-and-copy opens a new draft for a copy and submits the original target when unlocking', async () => {
    const calls = mockPlatform({ ok: true, draftId: 'draft-copy' }, { ok: true });
    const di = new DiContainer();
    di.registerValueOfToken(DI_CONTAINER_TOKEN, di);
    const target = { resourceId: 'page-blog', incarnation: 'first', accessVersion: 1 };
    const opener = { openDraft: vi.fn(), openRevision: vi.fn(), closeDocsOf: vi.fn(), retireDraft: vi.fn() };
    const busyPanel = { begin: vi.fn(), end: vi.fn() };
    mount(createElement(ProvideDi, { di }, createElement(ManagedPageControls, {
      host: document, words: PAGE_WORDS, busyPanel, opener,
      entity: { name: 'blog', target, livePattern: '/blog', drafts: [], managed: { palette: release.palette, version: release.version },
        meta: { scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' }, locked: true } },
    })));
    act(() => byId('pages-managed-copy').click());
    act(() => typeIn(byId<HTMLInputElement>('pages-managed-copy-pattern'), '/my-blog'));
    await settle(() => byId('pages-managed-copy-confirm').click());
    expect(opener.openDraft).toHaveBeenCalledWith('blogCopy', 'draft-copy');
    act(() => byId('pages-managed-detach').click());
    await settle(() => byId('pages-managed-detach-confirm').click());
    expect(calls).toEqual([
      { path: CONTENT_COMMAND_PATH, method: 'POST', body: { action: 'managedCopy', input: { target, name: 'blogCopy', pattern: '/my-blog' } } },
      { path: CONTENT_COMMAND_PATH, method: 'POST', body: { action: 'managedDetach', input: { target } } },
    ]);
    expect(busyPanel.end).toHaveBeenNthCalledWith(2, true);
  });

  it('@ui:workbench.distributions.native-managed-content reviews a native palette release and adds only checked items', async () => {
    const calls = mockPlatform({ ok: true, pages: release.pages, serverAllowed: false }, { ok: true, managed: 1 });
    const di = new DiContainer();
    di.registerValueOfToken(DI_CONTAINER_TOKEN, di);
    mount(createElement(ProvideDi, { di }, createElement(NativePaletteContent, { palette: release.palette, version: release.version })));
    expect(calls).toHaveLength(0);
    await settle(() => byId('native-palette-content-review').click());
    expect(byId<HTMLInputElement>('palette-install-content-include', document.querySelector<HTMLElement>('[data-name="account"]')!).disabled).toBe(true);
    await settle(() => byId('native-palette-content-install').click());
    expect(calls[1].body).toEqual({ action: 'managedReleaseInstall', input: {
      palette: release.palette, version: release.version, pages: { digest: release.pages?.digest, entries: [{ kind: 'prefabs', name: 'storyCard' }] },
    } });
  });
});
