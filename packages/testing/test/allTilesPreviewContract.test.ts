import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { IComponentSide } from '@mosetta/react';
import { renderTile } from '../src/testing';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', '.mosetta', 'build', 'coverage', 'fixtures', 'test', 'tests']);

// Headless utility tiles that intentionally render no DOM in full-app preview (they act on the
// host/document or wrap children) while still rendering a descriptive specimen card in palette mode.
const HEADLESS_IN_FULL_PREVIEW = new Set([
  'packages/blog-kit/tiles/script/script.component.tsx',
  'packages/editor/tiles/previewBridge/previewBridge.component.tsx',
  'packages/framework/tiles/updater/updater.component.tsx',
  'packages/i18n-kit/tiles/i18n/i18n.component.tsx',
  'packages/ui-kit-react/tiles/theme/theme.component.tsx',
]);

// Explicitly documented read-only serverAction allowlist for preview mode (empty by default).
const PREVIEW_ACTION_ALLOWLIST = new Set<string>();

function walkTileComponents(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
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

const ALL_TILES = [
  ...walkTileComponents(path.join(REPO_ROOT, 'packages')),
  ...walkTileComponents(path.join(REPO_ROOT, 'apps')),
].sort();

describe('All Mosetta UI tiles preview contract (PM-0039)', () => {
  it('discovers all first-party UI tiles dynamically', () => {
    expect(ALL_TILES.length).toBeGreaterThanOrEqual(60);
  });

  for (const absPath of ALL_TILES) {
    const rel = path.relative(REPO_ROOT, absPath).split(path.sep).join('/');

    it(`${rel} renders safely in palette and fullApp preview with 0 network/action calls`, async () => {
      const mod = await import(pathToFileURL(absPath).href) as { default?: IComponentSide<Record<string, unknown>> & { mount?: unknown } };
      expect(mod.default, `${rel} must default-export a defineComponentSide tile`).toBeTruthy();
      const tile = mod.default!;
      // Structural root mount tiles (`defineRootComponentSide`) mount the entire application tree
      // via host loader and are not drop-in palette/canvas UI blocks.
      if (typeof tile.mount === 'function') return;

      for (const mode of ['palette', true] as const) {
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
            reference: `@preview/${path.basename(path.dirname(absPath))}@0.0.1/${path.basename(absPath, '.component.tsx')}`,
          });
          await rendered.flush(6);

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
        }
      }
    });
  }
});
