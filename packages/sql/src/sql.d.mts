export type SqlValue = null | bigint | number | string | Uint8Array;
export type SqlEngine = 'libsql' | 'sqlite';
export interface SqlResult {
  columns: string[];
  rows: SqlValue[][];
  affected: bigint;
  lastInsertId: bigint | null;
  replicationIndex: bigint | null;
}
export interface SqlSession {
  execute(sql: string, args?: readonly SqlValue[]): Promise<SqlResult>;
}
export interface SqlDatabase extends SqlSession {
  withSession<T>(callback: (session: SqlSession) => Promise<T> | T): Promise<T>;
}
export interface SqlServer {
  readonly engine: SqlEngine;
  readonly port: number;
  readonly role: 'primary' | 'replica';
  readonly alive: boolean;
  database(name: string, options?: { consistency?: 'local' | 'primary' }): SqlDatabase;
  createDatabase(name: string): Promise<SqlDatabase>;
  close(): Promise<void>;
}
export interface SqlServerOptions {
  path: string;
  /** Defaults to libsql. Auto uses SQLite only on hosts without a native build. */
  engine?: SqlEngine | 'auto';
  /** Absolute path to a custom addon. Omit both options to use the environment or the platform package. */
  binary?: string;
  /** Trusted SHA-256 hex digest of the custom addon. Required with binary. */
  sha256?: string;
  listen?: boolean;
  primaryPort?: number;
  replication?: {
    role: 'primary' | 'replica';
    host: string;
    port: number;
    tls: { ca: string; cert: string; key: string };
  };
  compatibility?: { httpPort: number; adminPort: number };
  maxActiveNamespaces?: number;
  shutdownTimeoutMs?: number;
}
export function createServer(options: SqlServerOptions): Promise<SqlServer>;
