import { createRequire } from 'node:module';
import { FRAMEWORK_RESOLUTIONS } from '@distrojs/build/packagesResolver';

/**
 * The node side of the scanner: ONLY framework resolutions — files from the CLI's own
 * installation (systemjs etc. — its dependencies) that the build mixes in by itself.
 *
 * The package-catalog scanner itself is portable and lives in `@distrojs/build/scanner`: it
 * takes the file port and uses only sources and pnpm-lock.yaml from it — exactly what the
 * scanner isolate will have. Only `createRequire` remains here, because resolving the tool's
 * installation is an environment capability; in the isolate a pre-seeded map in the plan
 * replaces it.
 */
const cliRequire = createRequire(import.meta.url);

/** File for a framework specifier from the CLI installation (for frameworkDir in harnesses). */
export function frameworkFileOf(specifier) {
  return cliRequire.resolve(specifier);
}

/** `catalog.framework`: ready answers for the FRAMEWORK_RESOLUTIONS list. */
export function frameworkResolutions() {
  const framework = {};
  for (const spec of FRAMEWORK_RESOLUTIONS) framework[spec] = cliRequire.resolve(spec);
  return framework;
}
