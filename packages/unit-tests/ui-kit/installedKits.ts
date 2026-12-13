import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Resolve pnpm links before importing facets so JSX and other dependencies resolve from the kit.
export const installedKits = ['ui-kit-react', 'blog-kit', 'i18n-kit'].map((kit) => ({
  kit,
  namespace: `@mosetta/${kit}`,
  tiles: realpathSync(fileURLToPath(new URL(`../node_modules/@mosetta/${kit}/tiles`, import.meta.url))),
}));
