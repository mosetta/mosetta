// Build-config fixture: a toy ".magic compiler" esbuild plugin + an ssr banner hook.
import fs from 'node:fs';

export default {
  plugins({ target }) {
    if (target !== 'module') return [];
    return [{
      name: 'magic-notes',
      setup(build) {
        build.onLoad({ filter: /\.magic$/ }, (args) => ({
          contents: `export const NOTE = ${JSON.stringify(fs.readFileSync(args.path, 'utf8').trim().toUpperCase())};`,
          loader: 'js',
        }));
      },
    }];
  },
  esbuildOptions(options, { target }) {
    if (target !== 'ssr') return options;
    return { ...options, banner: { js: '// TAGGED-BY-HOOK' } };
  },
};
