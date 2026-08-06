// The COST of a live tree update, measured rather than argued about: the editor's preview now
// takes a new tree on every keystroke, so "who re-renders" stopped being an idle question.
//
// The harness renders the real DefaultRootComponent over fake modules that count their own
// renders, then changes ONE node's settings the way the content model does — new objects on the
// path down to it, the same objects everywhere else.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));

// ONE react copy for the whole bundle: nohoist gives every workspace package its own physical
// react, and two of them in a tree means "Invalid hook call" (same pinning as hookClient)
const R = fs.realpathSync(path.join(here, '..', 'node_modules'));
const REACT_ALIAS = {
  'react/jsx-runtime': path.join(R, 'react', 'jsx-runtime.js'),
  'react-dom/client': path.join(R, 'react-dom', 'client.js'),
  'react-dom': path.join(R, 'react-dom'),
  'react': path.join(R, 'react'),
  'scheduler': path.join(R, 'scheduler'),
};

describe('live tree update: what re-renders', () => {
  let tmp = '';
  let dom = null;
  let result = null;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'distrojs-tree-render-'));
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    const built = await esbuild.build({
      entryPoints: [path.join(here, 'harness', 'treeRenderHarness.tsx')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      alias: REACT_ALIAS,
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true, jsx: 'react-jsx' } },
    });
    const file = path.join(tmp, 'treeRender.mjs');
    fs.writeFileSync(file, built.outputFiles[0].text);
    const harness = await import(pathToFileURL(file).href);
    result = await harness.run();
  }, 120_000);

  afterAll(() => {
    dom?.window?.close();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('mounts every node once', () => {
    expect(result.mounted).toEqual({
      left: 1, 'left-1': 1, 'left-2': 1, right: 1, 'right-1': 1, 'right-2': 1, probe: 1,
    });
  });

  it('re-renders the edited node and the branch that holds it — nothing else', () => {
    // the whole point of the live update: a keystroke in the inspector costs the path to the node
    // it edits, not the page. Siblings, their children, and unrelated branches keep their identity
    // and are skipped by the renderer.
    expect(result.afterEdit).toEqual({
      left: 1, // the branch above it: its child list is a new object, so it renders again
      'left-1': 1, // the node that was actually edited
      'left-2': 0, // its sibling was not touched
      right: 0,
      'right-1': 0,
      'right-2': 0,
      probe: 0,
    });
  });
});
