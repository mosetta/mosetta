// @vitest-environment jsdom
import { DiContainer } from '@mosetta/di';
import type { IMediaUpload } from '@mosetta/react/editor';
import { MEDIA_UPLOAD_TOKEN, ProvideDi } from '@mosetta/react/internal';
import { PARENT_DI_TOKEN, PREVIEW_TYPE_TOKEN } from '@mosetta/runtime/client';
import { Fragment, act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MediaBrowser,
  MediaCatalog,
  MediaCropEditor,
  MediaDetailModal,
  MediaImageQueue,
  MediaLibraryClient,
  MediaPicker,
  MediaUploadClient,
  MediaUploadModal,
  computeAspectCrop,
  croppedPixelDimensions,
  resetHostMediaCapabilityCache,
} from '../src/index';
import type { IMediaItem } from '../src/index';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function urlToString(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function makeItem(overrides: Partial<IMediaItem> = {}): IMediaItem {
  const resourceId = overrides.resourceId ?? '11111111-1111-4111-8111-111111111111';
  const incarnation = overrides.incarnation ?? '22222222-2222-4222-8222-222222222222';
  return {
    resourceId,
    incarnation,
    reference: `/__mosetta__/media/resource/${resourceId}/${incarnation}`,
    type: 'image/png',
    size: 4096,
    published: false,
    publicUrl: null,
    scopeId: 'common',
    title: 'Hero Banner',
    description: 'Landing hero artwork',
    originalName: 'hero-banner.png',
    createdAt: Date.UTC(2026, 11, 20),
    width: 1600,
    height: 900,
    usages: [],
    inUse: false,
    historical: false,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  });
}

describe('@mosetta/media-picker', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const origFetch = globalThis.fetch;
  const origXhr = globalThis.XMLHttpRequest;

  beforeEach(() => {
    resetHostMediaCapabilityCache();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    globalThis.fetch = origFetch;
    globalThis.XMLHttpRequest = origXhr;
    vi.restoreAllMocks();
  });

  it('mode 1 (preview/SSR): renders static input and makes 0 fetch calls when preview mode is active', () => {
    const fetchSpy = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({})));
    globalThis.fetch = fetchSpy;

    const di = new DiContainer();
    di.registerValueOfToken(PREVIEW_TYPE_TOKEN, 'tile');

    act(() => {
      root.render(
        createElement(
          ProvideDi,
          { di },
          createElement(MediaPicker, {
            label: 'Hero image',
            kind: 'image',
            value: '/__mosetta__/media/resource/res-1/inc-1',
            onChange: vi.fn(),
          }),
        ),
      );
    });

    const el = host.querySelector('[data-test-id="media-picker-src"]');
    expect(el?.getAttribute('data-media-mode')).toBe('preview');
    expect(host.querySelector('[data-test-id="media-pick-src"]')).toBeNull();
    expect(host.querySelector('[data-test-id="media-upload-src"]')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('mode 2 (DI MEDIA_UPLOAD_TOKEN): enables library modal, upload, preview, and publish without capability probe', async () => {
    const item = makeItem();
    const fetchSpy = vi.fn<typeof fetch>((url) => {
      if (urlToString(url) === '/__mosetta__/media/library') {
        return Promise.resolve(jsonResponse({ items: [item], totalCount: 1, nextCursor: null }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    globalThis.fetch = fetchSpy;

    const uploader: IMediaUpload = {
      upload: vi.fn(() => Promise.resolve(item.reference)),
      preview: vi.fn((ref) => (ref === item.reference ? 'blob:local-preview' : null)),
      publish: vi.fn(() => Promise.resolve('https://cdn.example/hero.png')),
    };
    const parentDi = new DiContainer();
    parentDi.registerValueOfToken(MEDIA_UPLOAD_TOKEN, uploader);
    const childDi = new DiContainer();
    childDi.registerValueOfToken(PARENT_DI_TOKEN, parentDi);

    const onChange = vi.fn();
    act(() => {
      root.render(
        createElement(
          ProvideDi,
          { di: childDi },
          createElement(MediaPicker, {
            label: 'Hero image',
            kind: 'image',
            allowPublish: true,
            value: item.reference,
            onChange,
          }),
        ),
      );
    });

    expect(host.querySelector('[data-test-id="media-picker-src"]')?.getAttribute('data-media-mode')).toBe('di');
    expect(fetchSpy).not.toHaveBeenCalled();

    const publishBtn = host.querySelector<HTMLButtonElement>('[data-test-id="media-publish-src"]');
    expect(publishBtn).not.toBeNull();
    act(() => {
      publishBtn!.click();
    });
    await flush();
    expect(uploader.publish).toHaveBeenCalledWith(item.reference);

    const pickBtn = host.querySelector<HTMLButtonElement>('[data-test-id="media-pick-src"]');
    act(() => {
      pickBtn!.click();
    });
    await flush();

    const tile = document.querySelector<HTMLButtonElement>('[data-test-id="media-item"]');
    expect(tile).not.toBeNull();
    act(() => {
      tile!.click();
    });

    expect(onChange).toHaveBeenCalledWith(item.reference, {
      alt: 'Landing hero artwork',
      width: 1600,
      height: 900,
      mimeType: 'image/png',
    });
  });

  it('mode 3 (Mosetta host without DI token): auto-detects /__mosetta__/media/* once and enters full host mode', async () => {
    const fetchSpy = vi.fn<typeof fetch>((url) => {
      if (urlToString(url) === '/__mosetta__/project') {
        return Promise.resolve(jsonResponse({ capabilities: { media: '/__mosetta__/media/upload' } }));
      }
      return Promise.resolve(jsonResponse({ items: [], totalCount: 0, nextCursor: null }));
    });
    globalThis.fetch = fetchSpy;

    act(() => {
      root.render(createElement(MediaPicker, { label: 'Banner', kind: 'image', value: '', onChange: vi.fn() }));
    });
    await flush();

    expect(host.querySelector('[data-test-id="media-picker-src"]')?.getAttribute('data-media-mode')).toBe('host');
    expect(host.querySelector('[data-test-id="media-pick-src"]')).not.toBeNull();
    expect(host.querySelector('[data-test-id="media-upload-src"]')).not.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('mode 4 (standalone fallback): degrades cleanly on 404 without repeated probes and wires custom onUpload', async () => {
    const fetchSpy = vi.fn<typeof fetch>(() => Promise.resolve(new Response('Not found', { status: 404 })));
    globalThis.fetch = fetchSpy;
    const onChange = vi.fn();
    const onUpload = vi.fn(() => Promise.resolve('https://files.example/uploaded.png'));

    act(() => {
      root.render(
        createElement(
          Fragment,
          null,
          createElement(MediaPicker, { field: 'src', kind: 'image', value: '', onUpload, onChange }),
          createElement(MediaPicker, { field: 'poster', kind: 'image', value: '', onChange: vi.fn() }),
        ),
      );
    });
    await flush();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-test-id="media-picker-src"]')?.getAttribute('data-media-mode')).toBe('standalone');
    expect(host.querySelector('[data-test-id="media-pick-src"]')).toBeNull();
    expect(host.querySelector('[data-test-id="media-upload-src"]')).not.toBeNull();
    expect(host.querySelector('[data-test-id="media-upload-poster"]')).toBeNull();

    const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    const file = new File([new Uint8Array([1, 2, 3])], 'my-photo.png', { type: 'image/png' });
    await act(async () => {
      Object.defineProperty(fileInput!, 'files', { value: [file], configurable: true });
      fileInput!.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });

    expect(onUpload).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('https://files.example/uploaded.png', {
      alt: 'my photo',
      mimeType: 'image/png',
    });
  });

  it('handles MediaDetailModal 409 MEDIA_IN_USE conflict and protects referenced assets', async () => {
    const item = makeItem({ inUse: false });
    const fetchSpy = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({
      error: { code: 'MEDIA_IN_USE', message: 'File is referenced on home page.' },
      usages: [{ kind: 'pages', key: 'home', scopeId: 'common', draft: false, published: true }],
    }, 409)));
    globalThis.fetch = fetchSpy;

    const onUpdated = vi.fn();
    const onDeleted = vi.fn();
    act(() => {
      root.render(createElement(MediaDetailModal, { item, onClose: vi.fn(), onUpdated, onDeleted }));
    });

    const delBtn = document.querySelector<HTMLButtonElement>('[data-test-id="media-delete"]');
    act(() => {
      delBtn!.click();
    });
    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-test-id="media-delete-dialog-confirm"]');
    expect(confirmBtn).not.toBeNull();
    act(() => {
      confirmBtn!.click();
    });
    await flush();

    expect(onDeleted).not.toHaveBeenCalled();
    expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({ inUse: true }));
    expect(document.querySelector('[data-test-id="media-usage"]')?.textContent).toContain('home');
  });

  it('supports MediaBrowser listing, crop geometry, fuzzy filtering, and image queue concurrency cap', async () => {
    const a = makeItem({ resourceId: 'a', reference: '/__mosetta__/media/resource/a/inc-1', title: 'Sunset Beach', originalName: 'sunset.png' });
    const b = makeItem({ resourceId: 'b', reference: '/__mosetta__/media/resource/b/inc-1', title: 'Promo Clip', type: 'video/mp4', originalName: 'promo.mp4', inUse: true });
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.resolve(jsonResponse({ items: [a, b], totalCount: 2, nextCursor: null })));

    act(() => {
      root.render(createElement(MediaBrowser));
    });
    await flush();
    expect(host.querySelectorAll('[data-test-id="media-item"]').length).toBe(2);

    expect(MediaCatalog.filter([a, b], { query: 'snset', kind: '', publication: '', unused: false })).toEqual([a]);
    expect(MediaCatalog.filter([a, b], { query: '', kind: 'video', publication: '', unused: false })).toEqual([b]);
    expect(MediaCatalog.filter([a, b], { query: '', kind: '', publication: '', unused: true })).toEqual([a]);

    const crop = computeAspectCrop(1600, 1200, 16 / 9);
    expect(croppedPixelDimensions({ width: 1600, height: 1200 }, crop)).toEqual({ width: 1600, height: 900 });

    const queue = new MediaImageQueue(2);
    const started: number[] = [];
    const r1 = queue.acquire(() => started.push(1));
    const r2 = queue.acquire(() => started.push(2));
    const r3 = queue.acquire(() => started.push(3));
    expect(started).toEqual([1, 2]);
    expect(queue.active).toBe(2);
    r1();
    expect(started).toEqual([1, 2, 3]);
    r2();
    r3();
    expect(queue.active).toBe(0);
  });

  it('covers MediaUploadModal dropzone/file selection/crop/duplicate/upload and MediaUploadClient', async () => {
    const existing = makeItem({ resourceId: '33333333-3333-4333-8333-333333333333', title: 'Existing Shot' });
    const fetchSpy = vi.fn<typeof fetch>((url, init) => {
      const target = urlToString(url);
      if (target === '/__mosetta__/media/describe' && init?.method === 'GET') {
        return Promise.resolve(jsonResponse({ available: true }));
      }
      if (target === '/__mosetta__/media/describe' && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ available: true, title: 'AI Title', description: 'AI Desc' }));
      }
      if (target === '/__mosetta__/media/library') {
        const raw = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(raw) as { action?: string };
        if (body.action === 'checkDuplicate') return Promise.resolve(jsonResponse({ duplicate: existing }));
        if (body.action === 'saveMeta') return Promise.resolve(jsonResponse({ ok: true, item: existing }));
        return Promise.resolve(jsonResponse({ ok: true, item: existing }));
      }
      if (target === '/__mosetta__/media/upload') {
        return Promise.resolve(jsonResponse({
          upload: { url: 'https://upload.example/put', method: 'PUT', headers: { 'content-type': 'image/png' } },
          ticket: 'ticket-1',
        }));
      }
      if (target === 'https://upload.example/put') {
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      if (target === '/__mosetta__/media/complete') {
        return Promise.resolve(jsonResponse({ reference: existing.reference }));
      }
      if (target === '/__mosetta__/media/publish') {
        return Promise.resolve(jsonResponse({ url: 'https://cdn.example/shot.png' }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });
    globalThis.fetch = fetchSpy;
    class FakeXhr {
      status = 200;

      onload: (() => void) | null = null;

      onerror: (() => void) | null = null;

      upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };

      open(): void {}

      setRequestHeader(): void {}

      send(): void {
        this.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 });
        this.onload?.();
      }
    }
    globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;

    const uploadClient = new MediaUploadClient();
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'hero-shot.png', { type: 'image/png' });
    const ref = await uploadClient.upload(file);
    expect(ref).toBe(existing.reference);
    expect(await uploadClient.publish(ref)).toBe('https://cdn.example/shot.png');

    const onUploaded = vi.fn();
    const onUseExisting = vi.fn();
    act(() => {
      root.render(createElement(MediaUploadModal, {
        open: true,
        uploader: uploadClient,
        kind: 'image',
        onClose: vi.fn(),
        onUseExisting,
        onUploaded,
      }));
    });
    await flush();

    const fileInput = document.querySelector<HTMLInputElement>('[data-test-id="media-file"]');
    expect(fileInput).not.toBeNull();
    act(() => {
      Object.defineProperty(fileInput!, 'files', { value: [file], configurable: true });
      fileInput!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    const submitBtn = document.querySelector<HTMLButtonElement>('[data-test-id="media-upload-submit"]');
    expect(submitBtn?.disabled).toBe(false);
    act(() => {
      submitBtn!.click();
    });
    await flush();
    expect(onUploaded).toHaveBeenCalledWith(existing.reference, existing);

    const onPreset = vi.fn();
    const onRect = vi.fn();
    act(() => {
      root.render(createElement(MediaCropEditor, {
        previewUrl: 'blob:test',
        dimensions: { width: 1600, height: 1200 },
        preset: '16:9',
        rect: { x: 0, y: 0.1, w: 1, h: 0.75 },
        onPresetChange: onPreset,
        onRectChange: onRect,
      }));
    });
    const presetBtn = host.querySelector<HTMLButtonElement>('[data-test-id="media-crop-preset-1:1"]');
    act(() => {
      presetBtn!.click();
    });
    expect(onPreset).toHaveBeenCalledWith('1:1', expect.objectContaining({ h: 1 }));
    expect(await MediaLibraryClient.aiAvailable()).toBe(true);
    expect(await MediaLibraryClient.describeWithAi('data:image/webp;base64,AA==', 'a.png')).toEqual({
      available: true,
      title: 'AI Title',
      description: 'AI Desc',
    });
  });
});
