import { path } from '../nodeApi.mjs';
import { hashedAssetName } from '../hash.mjs';

export const ASSET_RE = /\.(png|jpe?g|gif|svg|webp|avif|ico|bmp|woff2?|ttf|eot|otf|mp4|webm|mp3|wav|ogg|pdf)$/i;

/**
 * Rollup plugin: turn `import x from './img.png'` into a value resolved at runtime by
 * @distrojs/runtime's __asset(rel, import.meta.url). Records {src,out} so the asset file can be
 * copied co-located with the module. `collected` is a Map(out -> srcAbsPath) (dedup by out name).
 */
export function assets(collected, extraExtensions, fileSystem) {
  // data-level extensibility: `assetExtensions` from distro.json widens the built-in
  // list — a custom asset type in the simple case needs no rollup plugin at all
  const extraRe = extraExtensions?.length
    ? new RegExp(`\\.(${extraExtensions.map((e) => e.replace(/^\./, '')).join('|')})$`, 'i')
    : null;
  const isAsset = (source) => ASSET_RE.test(source) || (extraRe && extraRe.test(source));
  return {
    name: 'distrojs-assets',
    async resolveId(source, importer) {
      if (!isAsset(source)) return null;
      const abs = importer ? path.resolve(path.dirname(importer), source) : path.resolve(source);
      return { id: `${abs}?distrojs-asset`, external: false };
    },
    load(id) {
      if (!id.endsWith('?distrojs-asset')) return null;
      const abs = id.slice(0, -'?distrojs-asset'.length);
      const buf = fileSystem.readFile(abs);
      // the asset's name derives from its CONTENT: editing an image changes the name inside the
      // artifact, so the file itself must be watched (the id carries a marker suffix, we watch
      // the clean path)
      this.addWatchFile(abs);
      const out = hashedAssetName(abs, buf);
      collected.set(out, abs);
      return (
        `import { __asset } from '@distrojs/runtime';\n` +
        `export default __asset(${JSON.stringify('./' + out)}, import.meta.url);\n`
      );
    },
  };
}
