// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IBlueprint } from '@mosetta/core';
import { DI_CONTAINER_TOKEN, DiContainer } from '@mosetta/di';
import {
  DefaultPageManager,
  EXTENSION_POINT_CLIENT_TOKEN,
  PAGE_MANAGER_TOKEN,
  PREVIEW_TYPE_TOKEN,
  TELEMETRY_TOKEN,
  TILES_HOLDER_TOKEN,
} from '@mosetta/runtime/client';
import type { IExtensionPointClient, ITilesHolder } from '@mosetta/runtime/client';
import { EXECUTION_ENV_TOKEN } from '@mosetta/server-action/internal';
import { ExtensionSlot, useComponent, useExtensionContext, useSettings } from '../src/react';
import { useExtensionPoint } from '../src/serverAction';
import { ProvideDi } from '../src/hooks/di';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let mounted: { host: HTMLDivElement; root: Root } | undefined;

function mount(node: ReturnType<typeof createElement>): HTMLDivElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted = { host, root };
  act(() => root.render(node));
  return host;
}

afterEach(() => {
  if (mounted) {
    act(() => mounted?.root.unmount());
    mounted.host.remove();
    mounted = undefined;
  }
});

describe('ExtensionSlot & useExtensionContext', () => {
  it('renders guest tiles in order, passes reactive context, scopes useComponent/useSettings, and isolates crashes via ErrorBoundary', () => {
    const errors: unknown[] = [];
    const telemetry = {
      child: () => ({
        error: (err: unknown, attrs: Record<string, unknown>, name: string) => {
          errors.push({ err, attrs, name });
        },
      }),
    };

    function HealthyGuest() {
      const ctx = useExtensionContext<{ readonly label: string }>();
      const comp = useComponent();
      const settings = useSettings<{ readonly badge: string }>();
      return createElement('div', {
        'data-guest': 'healthy',
        'data-ref': `${comp.reference.namespace}@${comp.reference.version}/${comp.reference.name}`,
        'data-badge': settings.badge,
      }, `Banner: ${ctx?.label ?? 'none'}`);
    }

    function CrashingGuest() {
      throw new Error('Guest tile crashed');
    }

    const modules = new Map<string, { reference: string; module: unknown }>([
      ['@acme/ok@1.0.0/banner/component', {
        reference: '@acme/ok@1.0.0/banner/component',
        module: { Component: HealthyGuest, defaultSettings: () => ({ badge: 'live' }) },
      }],
      ['@acme/bad@1.0.0/boom/component', {
        reference: '@acme/bad@1.0.0/boom/component',
        module: { Component: CrashingGuest, defaultSettings: () => ({}) },
      }],
    ]);

    const holder: ITilesHolder = {
      getModule: (ref) => modules.get(ref) ?? { reference: ref, error: new Error(`missing ${ref}`) },
    };

    const page: IBlueprint & { readonly extensions: Record<string, readonly { reference: string; palette: string; order: number }[]> } = {
      id: 'root',
      pattern: '/',
      reference: '@acme/host@1.0.0/root/component',
      children: [],
      extensions: {
        'workbench.home.banners': [
          { reference: '@acme/bad@1.0.0/boom/component', palette: '@acme/bad', order: 1 },
          { reference: '@acme/ok@1.0.0/banner/component', palette: '@acme/ok', order: 2 },
        ],
      },
    };

    const di = new DiContainer();
    di.registerValueOfToken(DI_CONTAINER_TOKEN, di);
    di.registerValueOfToken(PAGE_MANAGER_TOKEN, new DefaultPageManager(page));
    di.registerValueOfToken(TILES_HOLDER_TOKEN, holder);
    di.registerValueOfToken(TELEMETRY_TOKEN, telemetry as never);

    let setLabel!: (value: string) => void;
    function HostHarness() {
      const [label, update] = useState('Initial');
      setLabel = update;
      return createElement(
        ProvideDi,
        { di },
        createElement('div', { 'data-host': 'alive' }, 'Host OK'),
        createElement(ExtensionSlot, {
          name: 'workbench.home.banners',
          context: { label },
          fallback: createElement('span', { 'data-guest-fallback': '1' }, 'isolated'),
        }),
      );
    }

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const host = mount(createElement(HostHarness));
      expect(host.querySelector('[data-host="alive"]')?.textContent).toBe('Host OK');
      expect(host.querySelector('[data-guest-fallback="1"]')?.textContent).toBe('isolated');
      const healthy = host.querySelector('[data-guest="healthy"]');
      expect(healthy?.textContent).toBe('Banner: Initial');
      expect(healthy?.getAttribute('data-ref')).toBe('@acme/ok@1.0.0/banner');
      expect(healthy?.getAttribute('data-badge')).toBe('live');
      expect(errors).toHaveLength(1);

      act(() => setLabel('Updated'));
      expect(host.querySelector('[data-guest="healthy"]')?.textContent).toBe('Banner: Updated');
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('useExtensionPoint', () => {
  it('blocks calls in preview mode by default (PM-0039) and queries in live mode via DI client', async () => {
    const calls: { point: string; input: unknown }[] = [];
    const client: IExtensionPointClient = {
      query({ point, input }) {
        calls.push({ point, input });
        return Promise.resolve({
          ok: true,
          status: 200,
          body: {
            point,
            results: [{ palette: '@acme/badges', action: 'getBadges', ok: true, data: [{ label: '2 alerts' }] }],
          },
        });
      },
    };

    function Probe({ allowInPreview = false }: { readonly allowInPreview?: boolean }) {
      const state = useExtensionPoint({ point: 'mosetta.entity-badges', input: { ids: ['p1'] }, allowInPreview });
      return createElement('div', {
        'data-status': state.status,
        'data-count': String(state.results.length),
      });
    }

    // 1) Preview mode blocks calls when allowInPreview is false
    const previewDi = new DiContainer();
    previewDi.registerValueOfToken(DI_CONTAINER_TOKEN, previewDi);
    previewDi.registerValueOfToken(EXECUTION_ENV_TOKEN, 'client');
    previewDi.registerValueOfToken(PREVIEW_TYPE_TOKEN, 'palette');
    previewDi.registerValueOfToken(EXTENSION_POINT_CLIENT_TOKEN, client);

    const previewHost = mount(createElement(ProvideDi, { di: previewDi }, createElement(Probe)));
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls).toHaveLength(0);
    expect(previewHost.querySelector('[data-status]')?.getAttribute('data-status')).toBe('idle');

    // 2) Live mode executes batch query once
    act(() => mounted?.root.unmount());
    mounted?.host.remove();
    mounted = undefined;

    const liveDi = new DiContainer();
    liveDi.registerValueOfToken(DI_CONTAINER_TOKEN, liveDi);
    liveDi.registerValueOfToken(EXECUTION_ENV_TOKEN, 'client');
    liveDi.registerValueOfToken(PREVIEW_TYPE_TOKEN, null);
    liveDi.registerValueOfToken(EXTENSION_POINT_CLIENT_TOKEN, client);

    const liveHost = mount(createElement(ProvideDi, { di: liveDi }, createElement(Probe)));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls).toEqual([{ point: 'mosetta.entity-badges', input: { ids: ['p1'] } }]);
    expect(liveHost.querySelector('[data-status]')?.getAttribute('data-status')).toBe('success');
    expect(liveHost.querySelector('[data-count]')?.getAttribute('data-count')).toBe('1');
  });
});
