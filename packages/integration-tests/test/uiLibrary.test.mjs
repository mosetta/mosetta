// @distrojs/ui library contract, pinned:
//   1) primitives render with `dui:`-prefixed utility classes (the shadcn-style variant system);
//   2) ui.css (the OFFLINE tailwind build) actually contains those utilities + the .dui-root theme;
//   3) isolation: ui.css has NO global selectors (html/body/:root/:host) — the editor shares a
//      document with the page being edited, so a leaked reset would pollute foreign protocol space.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiPkg = path.join(here, '..', '..', 'ui');

describe('@distrojs/ui library contract', () => {
  let tmp = '';
  let css = '';

  function cls(id) {
    return document.querySelector(`[data-id="${id}"]`)?.className ?? '';
  }

  function escaped(c) {
    return `.${c.replace(/[:./[\]]/g, (m) => `\\${m}`)}`;
  }

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'distrojs-ui-'));

    const R = fs.realpathSync(path.join(here, '..', 'node_modules'));
    const REACT_ALIAS = {
      'react/jsx-runtime': path.join(R, 'react', 'jsx-runtime.js'),
      'react-dom/client': path.join(R, 'react-dom', 'client.js'),
      'react-dom': path.join(R, 'react-dom'),
      'react': path.join(R, 'react'),
      'scheduler': path.join(R, 'scheduler'),
    };

    const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
      url: 'http://localhost/',
      pretendToBeVisual: true,
    });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    if (!globalThis.MessageChannel) globalThis.MessageChannel = MessageChannel;

    const result = await esbuild.build({
      entryPoints: [path.join(here, 'harness', 'uiProbe.tsx')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      alias: REACT_ALIAS,
      tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
    });
    const file = path.join(tmp, 'probe.mjs');
    fs.writeFileSync(file, result.outputFiles[0].text);
    const { mount } = await import(pathToFileURL(file).href);

    mount(document.getElementById('host'));
    await new Promise((r) => setTimeout(r, 50));
  }, 120_000);

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('renders primitives with dui:-prefixed shadcn-style classes', () => {
    expect(cls('btn-default').includes('dui:bg-primary'), 'default button carries dui:bg-primary').toBeTruthy();
    expect(cls('btn-destructive').includes('dui:bg-destructive'), 'variant axis switches classes').toBeTruthy();
    expect(cls('btn-destructive').includes('dui:h-8'), 'size axis applied (sm)').toBeTruthy();
    expect(cls('btn-outline').includes('dui:border-input'), 'outline variant classes').toBeTruthy();
    expect(cls('btn-outline').endsWith('extra-class'), 'caller className appended LAST').toBeTruthy();
    expect(cls('btn-outline').includes('dui:bg-primary'), 'unpicked variant classes absent').toBe(false);
    expect(cls('card').includes('dui:bg-card'), 'card classes').toBeTruthy();
    expect(cls('input').includes('dui:border-input'), 'input classes').toBeTruthy();
    expect(cls('heading').includes('dui:text-2xl'), 'heading level variant').toBeTruthy();
    expect(cls('text').includes('dui:text-muted-foreground'), 'text tone variant').toBeTruthy();
  });

  it('covers all rendered utilities in the generated css/ slices + .dui-root theme', () => {
    // every utility class used by the RENDERED markup exists in the generated slices
    // (ui.css is dead — css/ carries base.css + per-component slices)
    const cssDir = path.join(uiPkg, 'css');
    css = fs.readdirSync(cssDir).map((n) => fs.readFileSync(path.join(cssDir, n), 'utf8')).join('\n');
    const used = new Set(
      [...document.querySelectorAll('[class]')]
        .flatMap((el) => el.className.split(/\s+/))
        .filter((c) => c.startsWith('dui:')),
    );
    const missing = [...used].filter((c) => !css.includes(escaped(c)));
    expect(missing, `css/ slices miss utilities: ${missing.join(', ')}`).toEqual([]);
    expect(css.includes('.dui-root'), 'theme + scoped preflight present').toBeTruthy();
    expect(css.includes('--dui-primary'), 'theme vars present').toBeTruthy();
  });

  it('pins drift: every dui:* class in src/ is present in the committed css/ slices', () => {
    // DRIFT pin: css/ generated OFFLINE and committed — editing dui:* classes
    // in src/ without re-running the generator must fail the suite, for EVERY class, rendered or not
    const srcFiles = [];
    (function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(entry.name)) srcFiles.push(p);
      }
    })(path.join(uiPkg, 'src'));
    const declared = new Set();
    for (const f of srcFiles) {
      for (const m of fs.readFileSync(f, 'utf8').matchAll(/dui:[A-Za-z0-9_./:[\]-]+/g)) declared.add(m[0]);
    }
    const stale = [...declared].filter((c) => !css.includes(escaped(c)));
    expect(stale, `ui.css is STALE — re-run \`yarn css\` in packages/ui; missing: ${stale.join(', ')}`).toEqual([]);
  });

  it('keeps isolation: no global selectors in ui.css', () => {
    const globals = [...css.matchAll(/(^|[}\n])\s*(html|body|:root|:host)[\s{,]/g)];
    expect(globals.length, 'ui.css must not touch html/body/:root/:host').toBe(0);
  });
});
