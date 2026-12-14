// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PaletteExtensionSettings } from '../tiles/content/paletteExtensionSettings';
import type { IPaletteExtensionsSnapshot } from '../tiles/content/paletteConsentClient';

vi.mock('../tiles/workbench/projectInfo', () => ({ useHostCapability: () => '/__mosetta__/distributions' }));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let mounted: { host: HTMLDivElement; root: Root } | undefined;

function mount(node: ReactElement): void {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted = { host, root };
  act(() => root.render(node));
}

afterEach(() => {
  if (mounted) {
    act(() => mounted?.root.unmount());
    mounted.host.remove();
    mounted = undefined;
  }
  vi.unstubAllGlobals();
});

const baseSnapshot: IPaletteExtensionsSnapshot = {
  owner: true,
  palette: '@mosetta/telemetry-app',
  version: '1.0.0',
  source: 'host',
  slots: [
    { id: '@mosetta/telemetry-app@1.0.0/alertBanner/component', tile: 'alertBanner', target: 'workbench.home.banners', order: 10, enabled: true },
  ],
  points: [
    { moduleId: '@mosetta/telemetry-app@1.0.0/alerts/server', action: 'entityBadges', point: 'mosetta.entity-badges', description: 'Active error badges', enabled: true },
  ],
};

describe('PaletteExtensionSettings', () => {
  it('@ui:workbench.distributions.extension-settings lists UI slots and data points and toggles each via PATCH', async () => {
    const requests: { method: string; url: string; body: Record<string, unknown> | null }[] = [];
    const responses: IPaletteExtensionsSnapshot[] = [
      baseSnapshot,
      {
        ...baseSnapshot,
        slots: baseSnapshot.slots.map((slot) => ({ ...slot, enabled: false })),
      },
    ];
    vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
      requests.push({
        method: init.method ?? 'GET',
        url,
        body: typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null,
      });
      return Promise.resolve(Response.json(responses.shift()));
    }));

    mount(createElement(PaletteExtensionSettings, { palette: '@mosetta/telemetry-app', version: '1.0.0' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const section = document.querySelector('[data-test-id="palette-extension-settings"]');
    expect(section).not.toBeNull();
    const toggles = [...document.querySelectorAll<HTMLInputElement>('[data-test-id="palette-extension-toggle"]')];
    expect(toggles).toHaveLength(2);
    expect(toggles[0]?.checked).toBe(true);
    expect(toggles[1]?.checked).toBe(true);

    await act(async () => {
      toggles[0]?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({
      method: 'PATCH',
      body: { kind: 'slot', name: 'workbench.home.banners', enabled: false },
    });
    const updated = document.querySelector<HTMLInputElement>('[data-test-id="palette-extension-toggle"][data-extension-kind="slot"]');
    expect(updated?.checked).toBe(false);
    expect(document.querySelector('[data-test-id="palette-extension-status"]')?.textContent).toContain('Disabled workbench.home.banners.');
  });

  it('hides the panel when a palette declares no extensions and disables toggles for non-owners', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({
      ...baseSnapshot,
      owner: false,
    }))));

    mount(createElement(PaletteExtensionSettings, { palette: '@mosetta/telemetry-app', version: '1.0.0' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const toggle = document.querySelector<HTMLInputElement>('[data-test-id="palette-extension-toggle"]');
    expect(toggle?.disabled).toBe(true);

    act(() => mounted?.root.unmount());
    mounted?.host.remove();
    mounted = undefined;

    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({
      ...baseSnapshot,
      slots: [],
      points: [],
    }))));
    mount(createElement(PaletteExtensionSettings, { palette: '@mosetta/ui-kit-react', version: '1.0.0' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-test-id="palette-extension-settings"]')).toBeNull();
  });
});
