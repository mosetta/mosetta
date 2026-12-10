export type TSymbolicationStatus = 'ok' | 'partial' | 'missing_map' | 'invalid_map';

export interface ISourceContextLine {
  readonly line: number;
  readonly text: string;
  readonly highlight: boolean;
}

export interface ISymbolicatedFrame {
  readonly raw: string;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  readonly fn?: string;
  readonly resolved: boolean;
}

export interface ISymbolicatedStack {
  readonly stackHash: string;
  readonly resolvedStack: string;
  readonly topFile: string;
  readonly topLine: number;
  readonly topCol: number;
  readonly topFunction: string;
  readonly status: TSymbolicationStatus;
  readonly symbolicatedAt: string;
  /** Strictly populated on-read after verifying code-read permission; NEVER stored in ClickHouse. */
  readonly sourceContext?: readonly ISourceContextLine[];
}

export interface ISymbolicatedStackRecord {
  readonly projectId: string;
  readonly stackHash: string;
  readonly tileBrand: string;
  readonly tileName: string;
  readonly tileVersion: string;
  readonly tileSide: string;
  readonly resolvedStack: string;
  readonly topFile: string;
  readonly topLine: number;
  readonly topCol: number;
  readonly topFunction: string;
  readonly status: TSymbolicationStatus;
  readonly symbolicatedAt?: string;
}

export interface IUnsymbolicatedStack {
  readonly projectId: string;
  readonly stackHash: string;
  readonly tileBrand: string;
  readonly tileName: string;
  readonly tileVersion: string;
  readonly tileSide: string;
  readonly rawStack: string;
}

export interface ISymbolicateRequestItem {
  readonly projectId: string;
  readonly stackHash: string;
  readonly tileBrand?: string;
  readonly tileName?: string;
  readonly tileVersion?: string;
  readonly tileSide?: string;
  readonly rawStack: string;
}

export interface ISymbolicateResponseItem {
  readonly projectId: string;
  readonly stackHash: string;
  readonly resolvedStack: string;
  readonly topFile: string;
  readonly topLine: number;
  readonly topCol: number;
  readonly topFunction: string;
  readonly status: TSymbolicationStatus;
}

/** Deterministic unsigned 64-bit decimal hash for in-memory/dev stack deduplication. */
export function computeStackHash(input: {
  readonly tileBrand: string;
  readonly tileName: string;
  readonly tileVersion: string;
  readonly tileSide: string;
  readonly rawStack: string;
}): string {
  const payload = `${input.tileBrand}\0${input.tileName}\0${input.tileVersion}\0${input.tileSide}\0${input.rawStack}`;
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < payload.length; i += 1) {
    hash ^= BigInt(payload.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(10);
}
