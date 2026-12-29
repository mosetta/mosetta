const DRIVE_RE = /^[a-z]:[\\/]/i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const FILE_URL_RE = /^file:\/\//i;
const UNC_RE = /^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/;
const DRIVE_SLASH_RE = /^([a-z]):\/(.*)$/i;

function normalizeSegments(parts, allowAboveRoot) {
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else if (allowAboveRoot) out.push('..');
    } else {
      out.push(part);
    }
  }
  return out;
}

function unwrapFileUrl(input) {
  if (!FILE_URL_RE.test(input)) return input;
  let rest = input.slice('file://'.length);
  if (/^localhost\//i.test(rest)) rest = rest.slice('localhost'.length);
  if (rest.startsWith('/')) {
    return rest.replace(/^\/([a-z])(?:%3a|:)([\\/])/i, '$1:$2');
  }
  return `//${rest}`;
}

function parsePath(raw) {
  let slashed = raw.replaceAll('\\', '/');
  if (/^\/\/[?.]\/unc\//i.test(slashed)) {
    slashed = `//${slashed.slice('//?/UNC/'.length)}`;
  } else if (/^\/\/[?.]\/[a-z]:\//i.test(slashed)) {
    slashed = slashed.slice('//?/'.length);
  }
  const unc = UNC_RE.exec(slashed);
  if (unc) {
    return {
      root: `unc://${unc[1].toLowerCase()}/${unc[2].toLowerCase()}`,
      segments: normalizeSegments((unc[3] ?? '').split('/'), false),
    };
  }
  const win = DRIVE_SLASH_RE.exec(slashed);
  if (win) {
    return {
      root: `drive:${win[1].toLowerCase()}`,
      segments: normalizeSegments(win[2].split('/'), false),
    };
  }
  if (slashed.startsWith('/')) {
    return {
      root: 'posix',
      segments: normalizeSegments(slashed.split('/'), false),
    };
  }
  return {
    root: null,
    segments: normalizeSegments(slashed.split('/'), true),
  };
}

function resolveAgainst(basePath, rawSource) {
  const parsed = parsePath(rawSource);
  if (parsed.root !== null) return parsed;
  return {
    root: basePath.root,
    segments: normalizeSegments(
      [...basePath.segments, ...parsed.segments],
      basePath.root === null,
    ),
  };
}

/** These are labels for embedded sources, never filesystem paths to open. */
function sourceLabel(source, basePath, index) {
  if (typeof source !== 'string' || !source || source.startsWith('<')) return source;
  if (SCHEME_RE.test(source) && !DRIVE_RE.test(source)) {
    if (!FILE_URL_RE.test(source)) return source;
    source = unwrapFileUrl(source);
  }
  const resolved = resolveAgainst(basePath, source);
  const windows = basePath.root?.startsWith('drive:') || basePath.root?.startsWith('unc:');
  const sameRoot = resolved.root === basePath.root || (windows && resolved.root === 'posix');
  const insideBase = sameRoot && basePath.segments.length <= resolved.segments.length
    && basePath.segments.every((seg, i) => windows
      ? resolved.segments[i].toLowerCase() === seg.toLowerCase()
      : resolved.segments[i] === seg);
  const candidate = insideBase
    ? resolved.segments.slice(basePath.segments.length).join('/')
    : resolved.segments.join('/');
  // pnpm and symlink resolution can expose the store, checkout and home directory.
  const label = `/${candidate}`;
  const dep = label.lastIndexOf('/node_modules/');
  if (dep !== -1) return label.slice(dep + 1);
  if (insideBase) return candidate;
  // Keep workspace source locations useful, but drop the checkout prefix.
  const workspace = label.lastIndexOf('/packages/');
  if (workspace !== -1) return label.slice(workspace + 1);
  const baseName = resolved.segments[resolved.segments.length - 1] ?? '';
  return `external/${index}/${baseName}`;
}

/** Preserve source indices, mappings and embedded text. Distinct copies of a dependency
 * can have the same package-relative name, so disambiguate them in source order. */
export function normalizeSourcemap(mapText, sourceBase, paths = null) {
  if (!mapText || typeof sourceBase !== 'string' || !sourceBase) return mapText;
  let parsed;
  try {
    parsed = JSON.parse(mapText);
  } catch {
    return mapText;
  }
  if (!Array.isArray(parsed?.sources)) return mapText;
  const basePath = parsePath(unwrapFileUrl(sourceBase));
  const labels = new Set();
  parsed.sources = parsed.sources.map((source, index) => {
    let label = sourceLabel(paths?.get(source) ?? source, basePath, index);
    if (typeof label !== 'string') return label;
    while (labels.has(label)) label = `copies/${index}/${label}`;
    labels.add(label);
    return label;
  });
  return JSON.stringify(parsed);
}
