import { crypto, path } from './nodeApi.mjs';

// Short content hash for asset cache-busting (build-time; Node crypto is fine here).
export function shortHash(buffer) {
  return crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 8);
}

// `image.png` + <buf> -> `image_a1b2c3d4.png`
export function hashedAssetName(sourcePath, buffer) {
  const ext = path.extname(sourcePath);
  const base = path.basename(sourcePath, ext);
  return `${base}_${shortHash(buffer)}${ext}`;
}
