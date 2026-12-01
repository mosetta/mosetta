// DIAGRAM ASSET PATH RESOLUTION: resolves relative image paths inside `@doc` comments and
// `apps/docs/guides/*.md` to canonical POSIX repo-relative paths (`packages/core/docs-assets/...`)
// so `docs:check` can verify files on disk and `compose.mjs` can upload them via MCP media tools.
import path from 'node:path';

const EXTERNAL_URL_RE = /^(?:https?:)?\/\/|^data:/i;

/**
 * Resolve a diagram `src` written in `fromRepoFile` (e.g. `packages/core/src/routing.ts` or
 * `apps/docs/guides/how-it-works.md`) into either an external URL or a normalized repo-relative
 * POSIX path.
 * @param {string} src
 * @param {string} [fromRepoFile]
 * @returns {{ kind: 'url', url: string } | { kind: 'repo', repoPath: string }}
 */
export function resolveDiagramAsset(src, fromRepoFile = '') {
  const trimmed = String(src ?? '').trim();
  if (!trimmed || EXTERNAL_URL_RE.test(trimmed) || trimmed.startsWith('/')) {
    return { kind: 'url', url: trimmed };
  }
  const normalizedFrom = String(fromRepoFile ?? '').replace(/\\/g, '/');
  const normalizedSrc = trimmed.replace(/\\/g, '/');
  if (normalizedSrc.startsWith('packages/') || normalizedSrc.startsWith('apps/')) {
    return { kind: 'repo', repoPath: path.posix.normalize(normalizedSrc) };
  }
  const baseDir = normalizedFrom ? path.posix.dirname(normalizedFrom) : '';
  const joined = baseDir ? path.posix.join(baseDir, normalizedSrc) : normalizedSrc;
  return { kind: 'repo', repoPath: path.posix.normalize(joined).replace(/^\.\//, '') };
}

/**
 * Default hero mosaic illustration path in the repository.
 */
export const HERO_MOSAIC_ASSET = 'apps/docs/assets/hero-mosaic.jpg';
