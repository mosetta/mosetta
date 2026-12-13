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
