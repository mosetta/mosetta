export interface IBrowserParsedPath {
  readonly root: string;
  readonly dir: string;
  readonly base: string;
  readonly ext: string;
  readonly name: string;
}

export interface IBrowserPath {
  readonly sep: '/';
  readonly delimiter: ':';
  readonly posix: IBrowserPath;
  readonly win32: IBrowserPath;
  normalize(filePath: string): string;
  resolve(...segments: string[]): string;
  join(...segments: string[]): string;
  isAbsolute(filePath: string): boolean;
  dirname(filePath: string): string;
  basename(filePath: string, ext?: string): string;
  extname(filePath: string): string;
  relative(from: string, to: string): string;
  parse(filePath: string): IBrowserParsedPath;
}

function normalizeArray(parts: readonly string[], allowAboveRoot: boolean): string[] {
  const res: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (res.length && res[res.length - 1] !== '..') res.pop();
      else if (allowAboveRoot) res.push('..');
    } else {
      res.push(part);
    }
  }
  return res;
}

function normalize(filePath: string): string {
  if (!filePath) return '.';
  const isAbs = filePath.startsWith('/');
  const trailingSlash = filePath.endsWith('/');
  const parts = normalizeArray(filePath.split('/'), !isAbs);
  let out = parts.join('/');
  if (!out && !isAbs) out = '.';
  if (out && trailingSlash) out += '/';
  return (isAbs ? '/' : '') + out;
}

function resolve(...segments: string[]): string {
  let resolvedPath = '';
  let resolvedAbsolute = false;
  for (let i = segments.length - 1; i >= -1 && !resolvedAbsolute; i--) {
    const part = i >= 0 ? segments[i] : '/';
    if (!part) continue;
    resolvedPath = `${part}/${resolvedPath}`;
    resolvedAbsolute = part.startsWith('/');
  }
  const parts = normalizeArray(resolvedPath.split('/'), !resolvedAbsolute);
  return (resolvedAbsolute ? '/' : '') + parts.join('/') || (resolvedAbsolute ? '/' : '.');
}

function join(...segments: string[]): string {
  const joined = segments.filter(Boolean).join('/');
  return joined ? normalize(joined) : '.';
}

function isAbsolute(filePath: string): boolean {
  return filePath.startsWith('/');
}

function dirname(filePath: string): string {
  if (!filePath) return '.';
  let end = filePath.length;
  while (end > 1 && filePath.charCodeAt(end - 1) === 47) end--;
  const idx = filePath.lastIndexOf('/', end - 1);
  if (idx === -1) return '.';
  if (idx === 0) return '/';
  let i = idx;
  while (i > 1 && filePath.charCodeAt(i - 1) === 47) i--;
  return filePath.slice(0, i);
}

function basename(filePath: string, ext?: string): string {
  if (!filePath) return '';
  let end = filePath.length;
  while (end > 0 && filePath.charCodeAt(end - 1) === 47) end--;
  if (end === 0) return '';
  const start = filePath.lastIndexOf('/', end - 1) + 1;
  let base = filePath.slice(start, end);
  if (ext && base.endsWith(ext) && base.length > ext.length) base = base.slice(0, -ext.length);
  return base;
}

function extname(filePath: string): string {
  const base = basename(filePath);
  const idx = base.lastIndexOf('.');
  return idx <= 0 ? '' : base.slice(idx);
}

function relative(from: string, to: string): string {
  const f = resolve(from);
  const t = resolve(to);
  if (f === t) return '';
  const fromParts = f.split('/').filter(Boolean);
  const toParts = t.split('/').filter(Boolean);
  let i = 0;
  const minLen = Math.min(fromParts.length, toParts.length);
  while (i < minLen && fromParts[i] === toParts[i]) i++;
  const up = fromParts.slice(i).map(() => '..');
  return [...up, ...toParts.slice(i)].join('/');
}

function parse(filePath: string): IBrowserParsedPath {
  const root = isAbsolute(filePath) ? '/' : '';
  const dir = dirname(filePath);
  const base = basename(filePath);
  const ext = extname(base);
  const name = ext ? base.slice(0, -ext.length) : base;
  return { root, dir: dir === '.' && !filePath.includes('/') ? '' : dir, base, ext, name };
}

const pathImpl = {
  sep: '/' as const,
  delimiter: ':' as const,
  normalize,
  resolve,
  join,
  isAbsolute,
  dirname,
  basename,
  extname,
  relative,
  parse,
} as IBrowserPath;
(pathImpl as { posix: IBrowserPath }).posix = pathImpl;
(pathImpl as { win32: IBrowserPath }).win32 = pathImpl;

export const path: IBrowserPath = pathImpl;
