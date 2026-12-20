import { describe, expect, it } from 'vitest';
import * as runtime from '@mosetta/dev-runtime';
import { devPreflight } from '../src/devPreflight.mjs';

const server = 'private/@example/app@1.0.0/demo/demo.server.mjs';
const files = (code: string) => new Map([[server, code]]);

describe('dev workerd preflight', () => {
  it('rejects disallowed static imports, literal imports and re-exports', () => {
    const check = devPreflight(runtime);
    for (const source of [
      'import fs from \'node:fs\';',
      'export * from \'node:os\';',
      'export const load = () => import(\'node:child_process\');',
    ]) {
      expect(() => check(files(source))).toThrow(/DISALLOWED_IMPORT.*demo\.server\.mjs:1.*node:/);
    }
    expect(check(files('import { createHash } from \'node:crypto\';'))).toEqual([]);
  });

  it('warns on a literal environment read and clears the warning after a rebuild', () => {
    const check = devPreflight(runtime);
    const issue = files('export function key() { return process.env[\'SECRET_KEY\']; }');
    const warnings = check(issue);
    expect(warnings).toEqual([expect.objectContaining({
      code: 'DISALLOWED_PROCESS_ENV', message: expect.stringContaining('process.env.SECRET_KEY'),
    })]);
    expect(check(issue)).toEqual(warnings);
    const clean = files(`
      // import 'node:fs'
      export const example = 'process.env.SECRET_KEY';
      export const mode = process.env.NODE_ENV;
    `);
    clean.set('public/other.mjs', 'import \'node:os\'');
    clean.set(server + '.map', 'not an ES module');
    expect(check(clean)).toEqual([]);
  });
});
