import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { gatherDocs } from '../../../tools/docs/gather.mjs';
import { exportReference } from '../../../tools/docs/export.mjs';

it('scans only the pinned palettes in node_modules, including their @doc and preview addresses', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'docs-palette-'));
  try {
    mkdirSync(path.join(repo, 'packages'));
    writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
      devDependencies: { '@mosetta/blog-kit': '1.0.0', 'unrelated-package': '1.0.0' },
    }));
    for (const name of ['@mosetta/blog-kit', '@mosetta/i18n-kit', 'unrelated-package']) {
      const dir = path.join(repo, 'node_modules', name);
      mkdirSync(path.join(dir, 'tiles', 'card'), { recursive: true });
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name, version: '1.0.0', mosetta: {}, exports: { './*': './tiles/*/*.component.tsx' },
      }));
      writeFileSync(path.join(dir, 'tiles/card/card.component.tsx'), '/**\n * @doc Product card\n */\nexport default {};\n');
    }
    const { documented, knownTiles } = gatherDocs(repo);
    expect(documented).toMatchObject([{ name: '@mosetta/blog-kit', version: '1.0.0' }]);
    expect([...knownTiles]).toEqual(['@mosetta/blog-kit/card']);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

it('rejects diagram paths outside package documentation assets', async () => {
  await expect(exportReference({
    repo: process.cwd(), out: tmpdir(), documented: [], knownTiles: new Set(), images: new Set(['../diagram.jpg']),
  })).rejects.toThrow('docs-assets');
});
