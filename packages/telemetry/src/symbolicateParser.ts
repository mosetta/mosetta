export interface IParsedStackFrame {
  readonly raw: string;
  readonly fn?: string;
  readonly source: string;
  readonly line: number;
  readonly column: number;
}

export interface IStackTileHint {
  readonly tileBrand?: string;
  readonly tileName?: string;
  readonly tileVersion?: string;
  readonly tileSide?: string;
}

// Matches V8 / Chrome / Node / Workers frames:
//   at fnName (https://host/path.js:1:48213)
//   at https://host/path.js:1:48213
const V8_FRAME_WITH_FN = /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+):(\d+):(\d+)\)\s*$/;
const V8_FRAME_BARE = /^\s*at\s+(?:async\s+)?(.+?):(\d+):(\d+)\s*$/;
// Matches Firefox / Safari frames:
//   fnName@https://host/path.js:1:48213
const GECKO_FRAME = /^\s*(.*?)@(.+?):(\d+):(\d+)\s*$/;
const PROJECT_PREFIX_RE = /^projects\/[a-z0-9][a-z0-9-]*\//;
const SAFE_MAP_KEY_RE = /^(?!.*\.\.)(?!\/)(?!.*\/\/)[A-Za-z0-9._@/-]+\.map$/;

function stripSourcePrefix(rawSource: string): string {
  let candidate = rawSource.trim();
  if (/^https?:\/\//i.test(candidate)) {
    try {
      candidate = new URL(candidate).pathname;
    } catch {
      // safe: malformed URL falls back to raw source path
    }
  } else if (candidate.startsWith('file://')) {
    candidate = candidate.slice('file://'.length);
  }
  candidate = candidate.replace(/\?.*$/, '').replace(/^\/+/, '');
  candidate = candidate.replace(PROJECT_PREFIX_RE, '');
  if (candidate.startsWith('private/')) candidate = candidate.slice('private/'.length);
  if (candidate.startsWith('public/')) candidate = candidate.slice('public/'.length);
  return candidate;
}

function tileFallbackMapKey(hint: IStackTileHint | undefined): string | null {
  if (!hint) return null;
  const parts = [hint.tileBrand, hint.tileName, hint.tileVersion, hint.tileSide].map((v) => (v ?? '').trim());
  if (parts.some((v) => !v)) return null;
  const [brand, name, version, side] = parts;
  const ext = side === 'server' || side === 'ssr' ? 'mjs' : 'js';
  const candidate = `${brand}@${version}/${name}/${side}.${ext}.map`;
  return SAFE_MAP_KEY_RE.test(candidate) ? candidate : null;
}

/** Parses minified JS stack traces and safely maps bundle URLs to private `.map` artifact keys. */
export class StackFrameParser {
  static parseLine(line: string): IParsedStackFrame | null {
    const withFn = V8_FRAME_WITH_FN.exec(line);
    if (withFn) {
      return {
        raw: line,
        fn: withFn[1].trim(),
        source: withFn[2].trim(),
        line: Number(withFn[3]),
        column: Number(withFn[4]),
      };
    }
    const bare = V8_FRAME_BARE.exec(line);
    if (bare) {
      return {
        raw: line,
        source: bare[1].trim(),
        line: Number(bare[2]),
        column: Number(bare[3]),
      };
    }
    const gecko = GECKO_FRAME.exec(line);
    if (gecko) {
      return {
        raw: line,
        ...(gecko[1].trim() ? { fn: gecko[1].trim() } : {}),
        source: gecko[2].trim(),
        line: Number(gecko[3]),
        column: Number(gecko[4]),
      };
    }
    return null;
  }

  /** Resolves a frame's source path into a safe project-relative private `.map` artifact key. */
  static resolveMapKey(source: string, hint?: IStackTileHint): string | null {
    const cleaned = stripSourcePrefix(source);
    if (cleaned && /\.(?:m?js)$/.test(cleaned)) {
      // Single-segment worker entry names like `index.js` / `entry.mjs` map to the tile's own bundle.
      if (!cleaned.includes('/')) {
        return tileFallbackMapKey(hint);
      }
      const key = `${cleaned}.map`;
      if (SAFE_MAP_KEY_RE.test(key)) return key;
    }
    return tileFallbackMapKey(hint);
  }
}
