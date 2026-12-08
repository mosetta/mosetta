import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const embeddedDir = resolve(here, '../src/embedded');
const tilesDir = resolve(here, '../tiles');

describe('@mosetta/editor/embedded entrypoint build safety', () => {
  it('never imports CSS files directly from JS library entrypoints under src/embedded', () => {
    const sourceFiles = readdirSync(embeddedDir)
      .filter((name) => /\.(ts|tsx|js|mjs)$/.test(name))
      .map((name) => join(embeddedDir, name));

    expect(sourceFiles.length).toBeGreaterThan(0);

    const cssImportPattern = /(?:^|\n)\s*import\s+(?:[^'"]*from\s+)?['"][^'"]+\.css['"]/m;
    for (const file of sourceFiles) {
      const text = readFileSync(file, 'utf8');
      expect(
        text,
        `${file} is part of a JS dependency entrypoint (built via buildDependency) and must not import .css files directly`,
      ).not.toMatch(cssImportPattern);
    }
  });

  it('loads @mosetta/ui/platform-theme.css via embedded editor tiles (treeView and canvas)', () => {
    const treeSource = readFileSync(join(tilesDir, 'treeView/treeView.component.tsx'), 'utf8');
    const canvasSource = readFileSync(join(tilesDir, 'canvas/canvas.component.tsx'), 'utf8');
    const expectedImport = 'import \'@mosetta/ui/platform-theme.css\';';
    expect(treeSource).toContain(expectedImport);
    expect(canvasSource).toContain(expectedImport);
  });
});
