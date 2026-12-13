import { describe, expect, it, vi } from 'vitest';
import { z } from '@mosetta/settings';
import type { IPageDoc } from '@mosetta/content';
import { EmbeddedEditorRuntime } from '../src/embedded/embeddedRuntime';

describe('EmbeddedEditorRuntime', () => {
  const initialDoc: IPageDoc = {
    id: 'home',
    reference: EmbeddedEditorRuntime.tileRef('demo', 'hero', '1.0.0'),
    pattern: '/',
    children: [
      {
        id: 'hero-1',
        reference: EmbeddedEditorRuntime.tileRef('demo', 'hero', '1.0.0'),
        settings: { heading: 'Hello' },
        children: [],
      },
    ],
  };

  it('builds catalog with Zod settings schemas, constructs isolated runtime, loads modules, resets, and disposes', async () => {
    const refs = EmbeddedEditorRuntime.editorRefsFor('1.2.3');
    expect(refs).toEqual({
      canvas: '@mosetta/editor@1.2.3/canvas',
      tree: '@mosetta/editor@1.2.3/treeView',
      bridge: '@mosetta/editor@1.2.3/previewBridge',
    });

    const heroComp = { Component: () => null };
    const editorModules = {
      canvas: { Component: () => null },
      treeView: { Component: () => null },
      previewBridge: { Component: () => null },
    };

    const bundle = EmbeddedEditorRuntime.buildCatalog({
      palette: { brand: 'demo', version: '1.0.0', title: 'Demo Kit', description: 'Demo palette' },
      tiles: [
        { name: 'hero', component: heroComp, schema: z.object({ heading: z.string() }) },
        { name: 'plain', component: { Component: () => null } },
      ],
      editorRefs: refs,
      editorModules,
    });
    expect(bundle.catalog).toHaveLength(2);
    expect(bundle.catalog[0].settings).toBeDefined();
    expect(bundle.catalog[1].settings).toBeUndefined();
    expect(bundle.distributions[0]).toMatchObject({
      namespace: 'demo',
      version: '1.0.0',
      title: 'Demo Kit',
      description: 'Demo palette',
      base: true,
    });
    expect(bundle.modules[refs.canvas]).toBe(editorModules.canvas);

    const onPublish = vi.fn();
    const runtime = new EmbeddedEditorRuntime({
      palette: { brand: 'demo', version: '1.0.0', title: 'Demo Kit' },
      tiles: [{ name: 'hero', component: heroComp }],
      initialDoc,
      editorRefs: refs,
      editorModules,
      outerHolder: null,
      onPublish,
    });

    await expect(runtime.loadEditorModules()).resolves.toBeUndefined();
    expect(runtime.session.snapshot().pageName).toBe('home');

    const updatedDoc: IPageDoc = {
      ...initialDoc,
      children: [{ ...initialDoc.children[0], settings: { heading: 'Updated' } }],
    };
    runtime.reset(updatedDoc);
    expect(runtime.backend.getLiveDoc().children[0].settings).toEqual({ heading: 'Updated' });

    runtime.dispose();
  });
});
