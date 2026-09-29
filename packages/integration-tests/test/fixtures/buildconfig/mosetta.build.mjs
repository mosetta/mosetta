// Build-config fixture: a toy ".magic compiler" client plugin + a server-side banner hook.
import fs from 'node:fs';

export default {
  clientPlugins({ target }) {
    if (target !== 'module') return [];
    return [{
      name: 'magic-notes',
      load(id) {
        if (!id.endsWith('.magic')) return null;
        return `export const NOTE = ${JSON.stringify(fs.readFileSync(id, 'utf8').trim().toUpperCase())};`;
      },
    }];
  },
  serverEsbuild(options, { target }) {
    if (target !== 'router') return options;
    return { ...options, banner: { js: '// TAGGED-BY-HOOK' } };
  },
};
