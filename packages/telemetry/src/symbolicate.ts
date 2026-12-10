import { originalPositionFor, sourceContentFor, TraceMap } from '@jridgewell/trace-mapping';
import { StackFrameParser } from './symbolicateParser';
import type {
  ISourceContextLine,
  ISymbolicatedFrame,
  ISymbolicatedStack,
  TSymbolicationStatus,
} from './symbolicateTypes';

export { computeStackHash } from './symbolicateTypes';
export type {
  ISourceContextLine,
  ISymbolicateRequestItem,
  ISymbolicateResponseItem,
  ISymbolicatedFrame,
  ISymbolicatedStack,
  ISymbolicatedStackRecord,
  IUnsymbolicatedStack,
  TSymbolicationStatus,
} from './symbolicateTypes';
export { StackFrameParser } from './symbolicateParser';
export type { IParsedStackFrame, IStackTileHint } from './symbolicateParser';

export interface ISourceMapSymbolicatorOptions {
  /** Reads a private `.map` JSON string by project-relative artifact key, or null when missing. */
  readonly readMap: (artifactMapKey: string) => Promise<string | null>;
  /** Maximum parsed TraceMap instances cached in LRU memory (default 64). */
  readonly maxEntries?: number;
  /** Maximum accepted `.map` byte size before degrading to `invalid_map` (default 8 MiB). */
  readonly maxMapBytes?: number;
}

export interface ISymbolicateInput {
  readonly rawStack: string;
  readonly stackHash: string;
  readonly tileBrand?: string;
  readonly tileName?: string;
  readonly tileVersion?: string;
  readonly tileSide?: string;
  /** MUST ONLY be set true after verifying caller has code-read permission on this project. */
  readonly includeSourceContext?: boolean;
  /** Number of lines before and after topLine (default 2 -> up to 5 context lines). */
  readonly contextRadius?: number;
}

type TCachedMap = { readonly kind: 'ok'; readonly map: TraceMap } | { readonly kind: 'missing' } | { readonly kind: 'invalid' };

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_MAP_BYTES = 8 * 1024 * 1024;
const MAX_FRAMES = 40;

function extractSourceContext(options: {
  readonly traceMap: TraceMap;
  readonly source: string;
  readonly line: number;
  readonly radius: number;
}): readonly ISourceContextLine[] | undefined {
  const { traceMap, source, line, radius } = options;
  const content = sourceContentFor(traceMap, source);
  if (typeof content !== 'string' || !content) return undefined;
  const allLines = content.split(/\r?\n/);
  if (line < 1 || line > allLines.length) return undefined;
  const clampedRadius = Math.max(1, Math.min(3, radius));
  const start = Math.max(1, line - clampedRadius);
  const end = Math.min(allLines.length, line + clampedRadius);
  const out: ISourceContextLine[] = [];
  for (let current = start; current <= end; current += 1) {
    out.push({
      line: current,
      text: (allLines[current - 1] ?? '').slice(0, 300),
      highlight: current === line,
    });
  }
  return out;
}

function formatResolvedFrame(frame: ISymbolicatedFrame): string {
  if (!frame.resolved || !frame.file || !frame.line) return frame.raw;
  const loc = `${frame.file}:${frame.line}:${frame.column ?? 1}`;
  return frame.fn ? `    at ${frame.fn} (${loc})` : `    at ${loc}`;
}

function buildTopSummary(
  frame: ISymbolicatedFrame,
  traceMap: TraceMap,
  input: ISymbolicateInput,
): { file: string; line: number; col: number; fn: string; ctx?: readonly ISourceContextLine[] } {
  const file = frame.file ?? '';
  const line = frame.line ?? 0;
  return {
    file,
    line,
    col: frame.column ?? 1,
    fn: frame.fn ?? '',
    ctx: input.includeSourceContext && file && line
      ? extractSourceContext({ traceMap, source: file, line, radius: input.contextRadius ?? 2 })
      : undefined,
  };
}

function symbolicationStatusOf(resolvedCount: number, frameCount: number, sawInvalid: boolean): TSymbolicationStatus {
  if (resolvedCount === 0) return sawInvalid ? 'invalid_map' : 'missing_map';
  return resolvedCount === frameCount ? 'ok' : 'partial';
}

/**
 * Portable LRU-cached source map symbolicator over `@jridgewell/trace-mapping`.
 * Safely degrades to raw stacks when source maps are missing, oversized, or corrupted.
 */
export class SourceMapSymbolicator {
  private readonly readMap: (artifactMapKey: string) => Promise<string | null>;

  private readonly maxEntries: number;

  private readonly maxMapBytes: number;

  private readonly cache = new Map<string, TCachedMap>();

  constructor(options: ISourceMapSymbolicatorOptions) {
    this.readMap = options.readMap;
    this.maxEntries = Math.max(4, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxMapBytes = Math.max(64 * 1024, options.maxMapBytes ?? DEFAULT_MAX_MAP_BYTES);
  }

  private cacheSet(key: string, value: TCachedMap): void {
    if (this.cache.has(key)) this.cache.delete(key);
    else if (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, value);
  }

  private async loadMap(mapKey: string): Promise<TCachedMap> {
    const existing = this.cache.get(mapKey);
    if (existing) {
      this.cache.delete(mapKey);
      this.cache.set(mapKey, existing);
      return existing;
    }
    let raw: string | null;
    try {
      raw = await this.readMap(mapKey);
    } catch {
      // safe: unreadable source map degrades gracefully to missing_map
      return { kind: 'missing' };
    }
    if (raw === null) {
      this.cacheSet(mapKey, { kind: 'missing' });
      return { kind: 'missing' };
    }
    if (raw.length > this.maxMapBytes) {
      this.cacheSet(mapKey, { kind: 'invalid' });
      return { kind: 'invalid' };
    }
    try {
      const parsed = new TraceMap(raw);
      const entry: TCachedMap = { kind: 'ok', map: parsed };
      this.cacheSet(mapKey, entry);
      return entry;
    } catch {
      // safe: corrupted or non-JSON source map degrades gracefully to invalid_map
      this.cacheSet(mapKey, { kind: 'invalid' });
      return { kind: 'invalid' };
    }
  }

  private async resolveSingleFrame(
    line: string,
    parsed: { readonly source: string; readonly line: number; readonly column: number; readonly fn?: string },
    input: ISymbolicateInput,
  ): Promise<{ readonly kind: 'ok'; readonly frame: ISymbolicatedFrame; readonly traceMap: TraceMap } | { readonly kind: 'invalid' } | { readonly kind: 'raw' }> {
    const mapKey = StackFrameParser.resolveMapKey(parsed.source, input);
    if (!mapKey) return { kind: 'raw' };
    const loaded = await this.loadMap(mapKey);
    if (loaded.kind === 'invalid') return { kind: 'invalid' };
    if (loaded.kind !== 'ok') return { kind: 'raw' };
    const pos = originalPositionFor(loaded.map, {
      line: Math.max(1, parsed.line),
      column: Math.max(0, parsed.column - 1),
    });
    if (!pos.source || pos.line === null) return { kind: 'raw' };
    const fn = pos.name ?? parsed.fn ?? '';
    return {
      kind: 'ok',
      traceMap: loaded.map,
      frame: {
        raw: line,
        file: pos.source,
        line: pos.line,
        column: (pos.column ?? 0) + 1,
        ...(fn ? { fn } : {}),
        resolved: true,
      },
    };
  }

  async symbolicate(input: ISymbolicateInput): Promise<ISymbolicatedStack> {
    const outLines: string[] = [];
    let resolvedCount = 0;
    let frameCount = 0;
    let sawInvalid = false;
    let top: { file: string; line: number; col: number; fn: string; ctx?: readonly ISourceContextLine[] } | null = null;

    for (const line of input.rawStack.split(/\r?\n/)) {
      const parsed = frameCount < MAX_FRAMES ? StackFrameParser.parseLine(line) : null;
      if (!parsed) {
        outLines.push(line);
        continue;
      }
      frameCount += 1;
      const step = await this.resolveSingleFrame(line, parsed, input);
      if (step.kind === 'invalid') sawInvalid = true;
      if (step.kind !== 'ok') {
        outLines.push(line);
        continue;
      }
      resolvedCount += 1;
      if (!top) top = buildTopSummary(step.frame, step.traceMap, input);
      outLines.push(formatResolvedFrame(step.frame));
    }

    const status = symbolicationStatusOf(resolvedCount, frameCount, sawInvalid);
    return {
      stackHash: input.stackHash,
      resolvedStack: resolvedCount > 0 ? outLines.join('\n') : input.rawStack,
      topFile: top ? top.file : '',
      topLine: top ? top.line : 0,
      topCol: top ? top.col : 0,
      topFunction: top ? top.fn : '',
      status,
      symbolicatedAt: new Date().toISOString(),
      ...(top?.ctx ? { sourceContext: top.ctx } : {}),
    };
  }
}
