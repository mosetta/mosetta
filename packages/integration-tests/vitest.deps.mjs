// Have Node import the CLI's standalone ESM bundles directly. Vitest 3 always
// inlines plain .mjs files before considering external, so mark only the two
// native loaders with a query and leave the actual bundles' URLs untouched.
export const nativeBundleLoaders = {
  name: 'mosetta:native-bundle-loaders',
  enforce: 'pre',
  async resolveId(id, importer) {
    if (!/\/(?:evaluate|serverPackage)\.mjs$/.test(id)) return;
    const source = await this.resolve(id, importer, { skipSelf: true });
    if (source?.id.includes('/packages/cli/src/')) return source.id + '?native-bundle-loader';
  },
};

export const server = {
  deps: {
    inline: [/@mosetta\//],
    external: [/\.mjs\?native-bundle-loader$/],
  },
};
