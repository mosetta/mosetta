import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { defineComponentSide, type IComponentSide } from '@mosetta/react';
import { renderTile } from '../src/testing';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', '.mosetta', 'build', 'coverage', 'fixtures', 'test', 'tests']);
const NATIVE_TARGET_DIR = 'packages/runtime-host/native/target';

// Headless utility tiles that intentionally render no DOM in full-app preview (they act on the
// host/document or wrap children) while still rendering a descriptive specimen card in palette mode.
const HEADLESS_IN_FULL_PREVIEW = new Set([
  'node_modules/@mosetta/blog-kit/tiles/script/script.component.tsx',
  'node_modules/@mosetta/i18n-kit/tiles/i18n/i18n.component.tsx',
  'node_modules/@mosetta/ui-kit-react/tiles/theme/theme.component.tsx',
  'node_modules/@mosetta/editor/tiles/previewBridge/previewBridge.component.tsx',
]);

// Explicitly documented read-only serverAction allowlist for preview mode (empty by default).
const PREVIEW_ACTION_ALLOWLIST = new Set<string>();

function walkTileComponents(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(REPO_ROOT, full).split(path.sep).join('/');
    if (rel === NATIVE_TARGET_DIR || rel.startsWith(`${NATIVE_TARGET_DIR}/`)) continue;
    if (entry.isDirectory()) walkTileComponents(full, out);
    else if (entry.isFile() && entry.name.endsWith('.component.tsx')) out.push(full);
  }
  return out;
}

function hasVisibleContent(container: HTMLElement): boolean {
  if ((container.textContent ?? '').trim().length > 0) return true;
  if (container.querySelector('img, video, svg, canvas, iframe, input, textarea, button, hr')) return true;
  return false;
}

const KIT_DIRS = ['ui-kit-react', 'blog-kit', 'i18n-kit', 'editor'].map((name) => 'node_modules/@mosetta/' + name);
const panel = defineComponentSide<Record<string, unknown>>({
  Component: () => 'Dock child',
  defaultSettings: () => ({}),
});
const ALL_TILES = [
  ...KIT_DIRS.flatMap((dir) => walkTileComponents(path.join(REPO_ROOT, dir, 'tiles'))),
  ...walkTileComponents(path.join(REPO_ROOT, 'packages')),
  ...walkTileComponents(path.join(REPO_ROOT, 'apps')),
].sort();

describe('Workspace UI tiles preview contract', () => {
  it('discovers all first-party UI tiles dynamically', () => {
    // Documentation and telemetry tiles now have their own repositories and preview tests.
    expect(ALL_TILES.length).toBeGreaterThanOrEqual(36);
    expect(ALL_TILES.some((file) => file.includes('/editor/tiles/telemetry'))).toBe(false);
    for (const [dir, minimum] of [['node_modules/@mosetta/editor', 10], ['node_modules/@mosetta/ui-kit-react', 19]] as const) {
      expect(ALL_TILES.filter((file) => file.startsWith(path.join(REPO_ROOT, dir) + path.sep)).length, dir)
        .toBeGreaterThanOrEqual(minimum);
    }
  });

  for (const absPath of ALL_TILES) {
    const rel = path.relative(REPO_ROOT, absPath).split(path.sep).join('/');

    it(`${rel} renders safely in palette and fullApp preview with 0 network/action calls`, async () => {
      const mod = await import(pathToFileURL(fs.realpathSync(absPath)).href) as { default?: IComponentSide<Record<string, unknown>> & { mount?: unknown } };
      expect(mod.default, `${rel} must default-export a defineComponentSide tile`).toBeTruthy();
      const tile = mod.default!;
      // Structural root mount tiles (`defineRootComponentSide`) mount the entire application tree
      // via host loader and are not drop-in palette/canvas UI blocks.
      if (typeof tile.mount === 'function') return;

      for (const mode of ['palette', true] as const) {
        const name = path.basename(absPath, '.component.tsx');
        // jsdom provides no layout observer. Verify a real dock child, not an error boundary.
        if (name === 'dock') vi.stubGlobal('ResizeObserver', class {
          observe() {}

          unobserve() {}

          disconnect() {}
        });
        const fetchCalls: string[] = [];
        const savedFetch = globalThis.fetch;
        globalThis.fetch = (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          fetchCalls.push(url);
          return Promise.reject(new Error(`Unexpected fetch in preview mode: ${url}`));
        };

        try {
          await using rendered = await renderTile(tile, {
            previewMode: mode,
            reference: `@preview/kit@0.0.1/${name}`,
            ...(name === 'dock' ? {
              settings: { panels: [{ id: 'tab', child: 'body', title: 'Preview', dock: 'center' }] },
              children: [{ id: 'body', tile: panel }],
            } : {}),
          });
          await rendered.flush(6);
          if (name === 'dock') expect(rendered.text()).toContain('Dock child');

          expect(fetchCalls, `${rel} (${String(mode)}) must not call fetch() in preview mode`).toEqual([]);

          const disallowedActions = rendered.actionCalls
            .map((c) => c.actionName)
            .filter((name) => !PREVIEW_ACTION_ALLOWLIST.has(name));
          expect(disallowedActions, `${rel} (${String(mode)}) must not invoke server actions in preview mode`).toEqual([]);

          const allowEmpty = mode === true && HEADLESS_IN_FULL_PREVIEW.has(rel);
          if (!allowEmpty) {
            expect(
              hasVisibleContent(rendered.container),
              `${rel} (${String(mode)}) rendered an empty container in preview mode`,
            ).toBe(true);
          }
        } finally {
          globalThis.fetch = savedFetch;
          if (name === 'dock') vi.unstubAllGlobals();
        }
      }
    });
  }
});
