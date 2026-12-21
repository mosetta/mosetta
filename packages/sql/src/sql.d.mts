export type SqlValue = null | bigint | number | string | Uint8Array;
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
  readonly port: number;
  database(name: string): SqlDatabase;
  createDatabase(name: string): Promise<SqlDatabase>;
  close(): Promise<void>;
}
export interface SqlServerOptions {
  path: string;
  binary?: string;
  sha256?: string;
  listen?: boolean;
  primaryPort?: number;
  shutdownTimeoutMs?: number;
}
export function createServer(options: SqlServerOptions): Promise<SqlServer>;
