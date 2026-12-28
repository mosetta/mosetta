import { describe, expect, it } from 'vitest';
import { checkServerFacetBundle, extractExternalSpecifiers } from '../../build/src/preflight.mjs';
import { emittedExternalImports } from '../../build/src/serverImports.mjs';

describe('server external imports', () => {
  it('reads emitted external names only, ignoring discarded dependencies and bundled code', () => {
    const external = { path: 'node:worker_threads', external: true };
    const result = {
      metafile: {
        inputs: { 'removed.js': { imports: [{ path: 'node:child_process', external: true }] } },
        outputs: { 'server.mjs': { imports: [{ path: './chunk.js' }, external, external] } },
      },
    };
    expect(emittedExternalImports(result)).toEqual(['node:worker_threads']);
    expect(emittedExternalImports({})).toBeUndefined();
  });

  it('recognizes compact module syntax, escaped names, comments and dynamic literals without a metafile', () => {
    const code = [
      'import{Worker as W}from"node:worker_threads";',
      'export*from"node:child_process";',
      'export{y}from"node:vm";',
      'import"node:net";',
      'export const task=()=>import/* chunk */("node:\\u0074ls");',
      'export const next=()=>import(`node:dgram`);',
      'const example = `import "node:cluster"`; // import "node:inspector"',
    ].join('\n');
    expect(extractExternalSpecifiers(code)).toEqual([
      'node:worker_threads', 'node:child_process', 'node:vm', 'node:net', 'node:tls', 'node:dgram',
    ]);
  });

  it.each(['server', 'ssr', 'migrations'])('checks the bundled %s code with or without engine metadata', (facet) => {
    const full = 'demo@1.0.0/entry/' + facet;
    const check = (jsCode: string, externalImports?: string[]) => checkServerFacetBundle({ full, facet, jsCode, externalImports });
    expect(() => check('import*as w from"node:worker_threads";')).toThrow(/FORBIDDEN_IMPORT.*node:worker_threads/);
    expect(() => check('export default {};', ['node:worker_threads'])).toThrow(/FORBIDDEN_IMPORT.*node:worker_threads/);
    expect(() => check('export default "import \'node:worker_threads\'";')).not.toThrow();
  });
});
