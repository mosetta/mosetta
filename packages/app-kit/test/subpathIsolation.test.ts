// Node / SSR environment check: server-safe subpaths must have zero React imports and work without DOM globals.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { downloadBlob, formatBytes, toCsv } from '../src/format';
import { SafeMarkdown } from '../src/markdownParser';
import { createLocalStore } from '../src/react/localStore';
import { fuzzySearch } from '../src/search';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('@mosetta/app-kit server & SSR isolation', () => {
  it('contains zero react imports across /search, /format, and /markdown/parser source trees', () => {
    const serverFiles = [
      'src/search.ts',
      'src/search/pathMatch.ts',
      'src/search/fuzzySearch.ts',
      'src/format.ts',
      'src/format/numbers.ts',
      'src/format/dates.ts',
      'src/format/exportData.ts',
      'src/markdownParser.ts',
      'src/markdown/inlineParser.ts',
      'src/markdown/safeMarkdown.ts',
    ];
    for (const rel of serverFiles) {
      const text = fs.readFileSync(path.join(PKG_ROOT, rel), 'utf8');
      expect(text, rel).not.toMatch(/from\s+['"]react(?:-dom)?['"]/);
    }
  });

  it('declares tree-shakeable subpath exports without auto-importing CSS in JS', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')) as {
      exports: Record<string, string>;
    };
    expect(pkg.exports['./search']).toBe('./src/search.ts');
    expect(pkg.exports['./markdown']).toBe('./src/markdown.ts');
    expect(pkg.exports['./markdown/parser']).toBe('./src/markdownParser.ts');
    expect(pkg.exports['./markdown.css']).toBe('./css/markdown.css');
    expect(pkg.exports['./format']).toBe('./src/format.ts');
    expect(pkg.exports['./react']).toBe('./src/react.ts');

    const mdView = fs.readFileSync(path.join(PKG_ROOT, 'src/markdown/safeMarkdownView.tsx'), 'utf8');
    expect(mdView).not.toMatch(/\.css['"]/);
  });

  it('runs /search, /format, /markdown/parser, and createLocalStore cleanly in pure Node without window/document', () => {
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');

    expect(fuzzySearch(['heading', 'button'], 'руфв', (s) => s)[0]?.item).toBe('heading');
    expect(formatBytes(2048)).toBe('2 KB');
    expect(toCsv([{ a: 1 }])).toBe('a\r\n1');
    expect(downloadBlob('data', 'file.txt')).toBe(false);
    expect(SafeMarkdown.parse('# Hello')).toHaveLength(1);

    const store = createLocalStore({ key: 'ssr-key', fallback: { count: 1 } });
    expect(store.get()).toEqual({ count: 1 });
    expect(store.getServerSnapshot()).toEqual({ count: 1 });
    expect(store.set({ count: 2 })).toEqual({ count: 2 });
    expect(store.get()).toEqual({ count: 2 });
    store.reset();
    expect(store.get()).toEqual({ count: 1 });
  });
});
