// Effective-ssr walk + transitive closure units. Moved from the integration
// suite (test/ssrClosure.mjs) — vitest imports the TS source directly, no esbuild rig.
import { describe, expect, it } from 'vitest';
import { MATCHED_PAGE_HEADER } from '../src/factory/shared';
import {
  artifactPath,
  canonicalDepSpecifier,
  collectSsrRefs,
  entityDirOf,
  entityFilePath,
  isCssEntityId,
  isRuntimeSubstitutedId,
  parseServerActionRoute,
  resolveClosure,
  ssrFullIdOf,
} from '../src/router/closure';

 
const node = (reference: string, extra: Record<string, unknown> = {}, children: any[] = []): any => ({ reference, children, ...extra });

describe('effective-ssr walk (collectSsrRefs)', () => {
  it('no root ssr:true → empty (shell-only default, zero closure work)', () => {
    expect(collectSsrRefs(node('app', {}, [node('a')]))).toEqual([]);
    expect(collectSsrRefs(node('app', { ssr: false }, [node('a')]))).toEqual([]);
  });

  it('ssr:false prunes the subtree; ssr:true deeper is a no-op (no islands)', () => {
    const tree = node('app', { ssr: true }, [
      node('a', {}, [node('deep')]),
      node('b', { ssr: false }, [node('island', { ssr: true })]),
    ]);
    expect(collectSsrRefs(tree)).toEqual(['app', 'a', 'deep']);
  });

  it('lazy subtrees excluded; fallbacks ride; refs dedup', () => {
    const tree = node('app', { ssr: true, fallback: 'fb' }, [
      node('lazyone', { lazy: true }, [node('under-lazy')]),
      node('a', { fallback: 'fb' }),
      node('a'),
    ]);
    expect(collectSsrRefs(tree)).toEqual(['app', 'fb', 'a']);
  });

  it('a node never says where its code lies: one of another source renders like any other', () => {
    // the catalog places code (one graph over every source); a stray `provider` on a node is no rule
    const tree = node('app', { ssr: true }, [node('card', { provider: 'shop' }, [node('under-card')])]);
    expect(collectSsrRefs(tree)).toEqual(['app', 'card', 'under-card']);
  });
});

describe('transitive closure (resolveClosure)', () => {
  it('reaches deps of deps; unknown ids stay edge-less', () => {
    const graph = { app: ['react'], a: ['ui', 'react'], ui: ['react'], react: [] };
    expect(resolveClosure(['app', 'a', 'unknown'], graph).sort())
      .toEqual(['a', 'app', 'react', 'ui', 'unknown']);
  });
});

import { DEFAULT_LANGUAGES } from '@mosetta/content/i18n';
import { contentBlobOf } from '@mosetta/content/manifest';
import { heldModuleOf, linkIdsOf } from '../src/ssr/closureLinker';
import { renderLiveDocument } from '../src/ssr/shellHtml';
import { SiteRequestHandler } from '../src/ssr/siteHandler';
import { fullGraphOf } from '../src/scriptEntries';
import { alignPage } from '../src/versionAlignment';
import {
  asDescriptor,
  isEngineId,
  isEntityId,
  privateDescriptorPathOf,
} from '../src/factory/boundaryHeaders';
import { parseRecomposeRefs } from '../src/factory/recomposeCodec';
import { actionLineInstruction } from '../src/siteComposition';
import { secretsEnv } from '../src/factory/shared';

describe('artifactPath and canonical closure helpers', () => {
  it('derives canonical public/private/dep paths without /modules/', () => {
    expect(artifactPath('deps/react@19.2.0')).toBe('deps/react@19.2.0/react@19.2.0.js');
    expect(artifactPath('deps/@mosetta/runtime@0.0.44')).toBe('deps/@mosetta/runtime@0.0.44/runtime@0.0.44.js');
    expect(artifactPath('deps/react@19.2.0/index')).toBe('deps/react@19.2.0/index.js');
    expect(artifactPath('deps/@acme/esm@1.0.0/mod.mjs')).toBe('deps/@acme/esm@1.0.0/mod.mjs');
    expect(canonicalDepSpecifier('pkg/index.js')).toBe('pkg/index');
    expect(canonicalDepSpecifier('highlight.js')).toBe('highlight.js');
    expect(artifactPath('@acme/ui@1.0.0/forms/hero/component')).toBe('@acme/ui@1.0.0/forms/hero/hero.component.js');
    expect(artifactPath('@acme/ui@1.0.0/forms/hero/server')).toBe('@acme/ui@1.0.0/forms/hero/hero.server.mjs');
    expect(artifactPath('@acme/ui@1.0.0/forms/hero/ssr')).toBe('@acme/ui@1.0.0/forms/hero/hero.ssr.mjs');
    expect(entityDirOf('@acme/ui@1.0.0/forms/hero/component')).toBe('@acme/ui@1.0.0/forms/hero');
    expect(entityFilePath('@acme/ui@1.0.0/forms/hero/component', 'hero.styles.css')).toBe('@acme/ui@1.0.0/forms/hero/hero.styles.css');
    expect(ssrFullIdOf('@acme/ui@1.0.0/forms/hero/component')).toBe('@acme/ui@1.0.0/forms/hero/ssr');
    expect(ssrFullIdOf('@acme/ui@1.0.0/forms/hero')).toBe('@acme/ui@1.0.0/forms/hero/ssr');
    expect(isRuntimeSubstitutedId('deps/react@19.2.0/jsx-runtime.js')).toBe(true);
    expect(isCssEntityId('deps/@acme/ui@1.0.0/theme.css')).toBe(true);
    expect(parseServerActionRoute('/api/server-action/@acme/shop@1.2.3/forms/checkout/server/charge')).toEqual({
      fullId: '@acme/shop@1.2.3/forms/checkout/server',
      actionName: 'charge',
    });
    expect(parseServerActionRoute('/api/server-action/@acme/shop@1.2.3/forms/checkout/component/charge')).toBeNull();
  });

  it('validates canonical entity ids, private descriptor paths, recompose refs, and action line routing', () => {
    expect(isEntityId('@acme/shop@1.0.0/forms/checkout/server')).toBe(true);
    expect(isEntityId('deps/react@19.2.0')).toBe(true);
    expect(isEntityId('invalid-id')).toBe(false);
    expect(isEngineId('@acme/shop@1.0.0/forms/checkout/server')).toBe(false);
    expect(isEngineId('@acme/shop@1.0.0/forms/checkout/ssr')).toBe(true);
    expect(isEngineId('@acme/shop@1.0.0/forms/checkout/component')).toBe(false);
    expect(asDescriptor({
      id: '@acme/shop@1.0.0/forms/checkout/server',
      integrity: 'sha256-abc',
      assets: ['query.wasm'],
    })).toEqual({
      id: '@acme/shop@1.0.0/forms/checkout/server',
      integrity: 'sha256-abc',
      assets: ['query.wasm'],
    });
    expect(asDescriptor({
      id: '@acme/shop@1.2.3/forms/button/server',
      assets: ['@acme/shop@1.2.3/forms/button/button.styles.css'],
    })).toEqual({
      id: '@acme/shop@1.2.3/forms/button/server',
      integrity: undefined,
      assets: ['@acme/shop@1.2.3/forms/button/button.styles.css'],
    });
    for (const badAsset of ['../evil.css', 'a/../b.css', 'a/./b.css', '/abs.css', 'trailing/', 'a//b.css', 'a%2fb.css']) {
      expect(asDescriptor({ id: '@acme/shop@1.2.3/forms/button/server', assets: [badAsset] }), badAsset).toBeNull();
    }
    expect(asDescriptor({ id: 'bad-id' })).toBeNull();
    expect(privateDescriptorPathOf('@acme/shop@1.0.0/forms/checkout/checkout.server.mjs')).toBe('@acme/shop@1.0.0/forms/checkout/checkout.server.json');
    expect(privateDescriptorPathOf('@acme/shop@1.0.0/forms/checkout/checkout.ssr.mjs')).toBe('@acme/shop@1.0.0/forms/checkout/checkout.ssr.json');
    expect(privateDescriptorPathOf('deps/@acme/esm@1.0.0/mod.mjs')).toBeNull();
    expect(parseRecomposeRefs(JSON.stringify({
      ids: ['@acme/ui@1.0.0/hero/component', 'deps/react@19.2.0'],
    }))).toEqual(['@acme/ui@1.0.0/hero/component', 'deps/react@19.2.0']);
    expect(() => parseRecomposeRefs(JSON.stringify({ ids: ['bad-id'] }))).toThrow();
    expect(secretsEnv(
      { cacheId: 'sa:@acme/shop@1.0.0/forms/checkout/server' } as Parameters<typeof secretsEnv>[0],
      (mod) => mod,
    )).toEqual({ SECRETS: { namespace: '@acme/shop', name: 'forms/checkout' } });
    expect(secretsEnv(
      { cacheId: 'site:@acme/shop@1.0.0/main/ssr:abc' } as Parameters<typeof secretsEnv>[0],
      (mod) => mod,
    )).toEqual({});

    const site = {
      entities: [],
      catalog: {},
      graph: {},
      privateTileHostOf: new Map([['@acme/shop@1.0.0/forms/checkout/server', 'host-1']]),
    };
    const inst = actionLineInstruction('/api/server-action/@acme/shop@1.0.0/forms/checkout/server/submit', [], [], [], site);
    expect(inst).not.toBeInstanceOf(Response);
    expect((inst as { cacheId: string }).cacheId).toBe('sa:@acme/shop@1.0.0/forms/checkout/server');
  });

  it('canonicalizes shorthand blueprint refs in collectSsrRefs, linkIdsOf, heldModuleOf, renderLiveDocument, and SiteRequestHandler', async () => {
    const shellShort = '@acme/site@1.0.0/shell';
    const shellCanonical = '@acme/site@1.0.0/shell/component';
    const cardShort = '@acme/ui@1.0.0/card';
    const cardCanonical = '@acme/ui@1.0.0/card/component';
    const fbShort = '@acme/ui@1.0.0/fallback';
    const fbCanonical = '@acme/ui@1.0.0/fallback/component';
    const utilsDep = 'deps/@acme/utils@1.0.0';

    const pageDoc = {
      id: 'home',
      pattern: '/',
      reference: shellShort,
      fallback: fbShort,
      ssr: true,
      children: [{ id: 'c1', reference: cardShort, children: [] }],
    };

    expect(collectSsrRefs(pageDoc)).toEqual([shellCanonical, fbCanonical, cardCanonical]);

    const catalog = {
      [shellCanonical]: { id: shellCanonical, dependencies: [utilsDep] },
      [cardCanonical]: { id: cardCanonical, dependencies: [] },
      [fbCanonical]: { id: fbCanonical, dependencies: [] },
      [utilsDep]: { id: utilsDep, dependencies: [] },
    };
    const view = alignPage(pageDoc, catalog, fullGraphOf(catalog));
    expect(linkIdsOf(view)).toEqual([shellCanonical, fbCanonical, cardCanonical, utilsDep]);

    const held = new Map([
      [shellCanonical, { reference: shellCanonical, module: { Component: () => null } }],
      [cardCanonical, { reference: cardCanonical, module: { Component: () => null } }],
    ]);
    expect(heldModuleOf(held, shellShort)?.reference).toBe(shellCanonical);
    expect(heldModuleOf(held, cardShort)?.reference).toBe(cardCanonical);

    const linkedBatches: string[][] = [];
    const renderRes = await renderLiveDocument({
      binding: {
        substitutions: {},
        renderShell: ({ app }) => Promise.resolve(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`<!doctype html><html><body>ssr=${Boolean(app)}</body></html>`));
            controller.close();
          },
        })),
      },
      request: new Request('https://site.test/'),
      env: undefined,
      base: 'https://cdn.test/',
      tileHostBases: {},
      view,
      languages: DEFAULT_LANGUAGES,
      link: (ids) => {
        linkedBatches.push([...ids]);
        const root = heldModuleOf(held, view.doc.reference)?.module as { Component: unknown } | undefined;
        return Promise.resolve({ app: root ? { Component: root.Component } : null });
      },
    });
    expect(renderRes.status).toBe(200);
    expect(renderRes.headers.get(MATCHED_PAGE_HEADER)).toBe('home');
    expect(renderRes.headers.get('x-mosetta-degraded')).toBeNull();
    expect(linkedBatches).toEqual([[shellCanonical, fbCanonical, cardCanonical, utilsDep]]);
    const html = await renderRes.text();
    expect(html).toContain('"ssrRendered":true');

    const pageBlob = contentBlobOf(pageDoc);
    const contentFiles = new Map<string, string>([
      ['manifest.json', JSON.stringify({
        version: 1,
        revision: 1,
        generation: 'gen-1',
        config: { namespace: '@acme/site', languages: ['en'], defaultLanguage: 'en' },
        routes: [{ pattern: '/', name: 'home', rev: 1, blob: pageBlob.key }],
      })],
      [pageBlob.key, pageBlob.json],
    ]);
    const handler = new SiteRequestHandler({
      substitutions: {},
      renderShell: () => Promise.resolve(new ReadableStream({
        start(c) {
          c.close();
        },
      })),
    });
    const recomposeRes = await handler.handle(
      new Request('https://site.test/', { headers: { 'x-mosetta-content-generation': 'gen-1' } }),
      {
        CONTENT_PROVIDER: { name: 'content', store: 'content', intent: 'read', connector: { transport: 'capability', binding: 'CONTENT' } },
        CONTENT: {
          get: (key: string) => {
            const body = contentFiles.get(key);
            return Promise.resolve(body ? new Response(body) : new Response(null, { status: 404 }));
          },
        },
        COMPOSED: [],
      } as never,
      {
        base: 'https://cdn.test/',
        descriptor: {
          catalog,
          graph: fullGraphOf(catalog),
          tileHostBases: {},
          baseOf: () => 'https://cdn.test/',
          baseOfNamespace: () => 'https://cdn.test/',
        },
      },
    );
    expect(recomposeRes.status).toBe(409);
    expect(recomposeRes.headers.get('x-mosetta-recompose-refs')).toBe('1');
    expect(await recomposeRes.json()).toEqual({ ids: [shellCanonical, fbCanonical, cardCanonical, utilsDep] });
  });
});
