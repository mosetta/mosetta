// Css minification — a prod post-pass by the SAME engine that compresses js (there is
// deliberately no second css stack in the kit, rationale in `css.mjs`). Pins:
//  1) prod compresses EVERY css artifact, dev does not touch css at all (dev-mode readability is
//     a contract);
//  2) compression does not break OUR semantics: the `.<full>` scope prefix and the `url()` link to
//     the co-located hashed asset survive minification;
//  3) it is compression, not rewriting: every class name and custom property of the dev version is
//     also in the minified one (checked on the real 120-kilobyte vendor css, not just the fixture);
//  4) the css entity's `integrity` is computed over the SERVED (minified) bytes — otherwise the
//     runner would reject the delivery.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from '../../build/src/build.mjs';
import { artifactKeyOf, tileScopeClass } from '../../build/src/moduleName.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { readThreeTierCatalogFromMemFs } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

describe('css minification', () => {
  let dev = null;
  let prod = null;
  let cssFiles = [];

  beforeAll(async () => {
    dev = await build(root, { ...nodeBinding, mode: 'development', log: () => {} });
    prod = await build(root, { ...nodeBinding, mode: 'production', log: () => {} });
    cssFiles = [...dev.fs.files.keys()].filter((k) => k.endsWith('.css'));
  }, 2 * COLD_BUILD_TIMEOUT);

  // 1) — prod is smaller, dev untouched
  it('prod compresses every css artifact, dev stays readable', () => {
    expect(cssFiles.length > 5, `enough css artifacts to check (found ${cssFiles.length})`).toBe(true);
    let devTotal = 0;
    let prodTotal = 0;
    for (const rel of cssFiles) {
      const before = dev.fs.get(rel);
      const after = prod.fs.get(rel);
      expect(after, `${rel} also exists in prod`).toBeTruthy();
      devTotal += Buffer.byteLength(before);
      prodTotal += Buffer.byteLength(after);
      expect(Buffer.byteLength(after) < Buffer.byteLength(before), `${rel}: prod version is compressed`).toBe(true);
      // dev — exactly what the author wrote (plus scope/url), with newlines and indentation
      expect(/\n\s+[-\w]+:/.test(before), `${rel}: dev css is NOT minified (indentation kept)`).toBe(true);
    }
    expect(prodTotal < devTotal * 0.95, `total savings are noticeable: ${devTotal} → ${prodTotal}`).toBe(true);
  });

  // 2) — the module scope and the hashed asset survive compression
  it('scope prefix and co-located url() asset survive minification', () => {
    const HELLO = '@fixture/renderapp@0.0.1/hello/component';
    const helloCss = prod.fs.get('public/@fixture/renderapp@0.0.1/hello/hello.styles.css');
    expect(helloCss.includes(`.${tileScopeClass(HELLO)} `), 'module scope prefix alive after minification').toBe(true);
    const asset = /url\(\.\/([-\w.]+\.svg)\)/.exec(helloCss) ?? /url\(["']\.\/([-\w.]+\.svg)["']\)/.exec(helloCss);
    expect(asset, `co-located asset link alive after minification (css: ${helloCss})`).toBeTruthy();
    expect(prod.fs.get(`public/@fixture/renderapp@0.0.1/hello/${asset[1]}`), `asset ${asset[1]} emitted alongside`).toBeTruthy();
  });

  // 3) — nothing lost: classes and custom properties survive in ALL artifacts
  // comments are stripped before the diff: their disappearance IS minification (otherwise "e.g."
  // inside a comment reads as a `.g` class and the test catches a phantom)
  it('every class and custom property is preserved, vendor css included', () => {
    const tokensOf = (css) => new Set(
      [...css.replace(/\/\*[\s\S]*?\*\//g, ' ').matchAll(/(?:\.|--)[a-zA-Z][-\w]*/g)].map((m) => m[0]),
    );
    for (const rel of cssFiles) {
      const before = tokensOf(dev.fs.get(rel));
      const lost = [...before].filter((t) => !tokensOf(prod.fs.get(rel)).has(t));
      expect(lost.length, `${rel}: the minifier lost ${lost.length} names: ${lost.slice(0, 5).join(', ')}`).toBe(0);
    }
  });

  // 4) — the css entity's integrity is computed over the minified bytes
  it('css entity integrity matches the minified bytes', () => {
    const entities = readThreeTierCatalogFromMemFs(prod.fs, 'public');
    const cssEntities = entities.filter((e) => e.reference?.type === 'css');
    expect(cssEntities.length > 0, 'css entities exist in the catalog').toBe(true);
    const sri = (bytes) => `sha256-${crypto.createHash('sha256').update(bytes).digest('base64')}`;
    for (const e of cssEntities) {
      const bytes = prod.fs.get(`public/${artifactKeyOf(e.id, 'css')}`);
      expect(e.integrity, `${e.id}: integrity over the served (compressed) bytes`).toBe(sri(bytes));
    }
  });
});
