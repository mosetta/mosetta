import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// The dev bundle runs from a temporary directory. Resolve installed host modules from
// their actual importer so workers and native assets retain their package-relative URLs.
export const installedHostPackages = {
  name: 'mosetta-installed-hosts',
  setup(build) {
    build.onResolve({ filter: /^@mosetta\/(node-host|isolate|sql)(\/|$)/ }, ({ path: name, importer }) => ({
      path: pathToFileURL(createRequire(importer).resolve(name)).href, external: true,
    }));
  },
};
