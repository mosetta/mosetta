// Per-project node:sqlite database pool for WAL file-backed or :memory: project databases.
import fs from 'node:fs';
import path from 'node:path';
import { SqliteValidationError } from './errors';
import { NodeSqliteDatabaseRpc } from './nodeSqliteDatabase';
import type { INodeSqliteOptions, NodeSqliteDatabase } from './nodeSqliteDatabase';

export interface INodeSqliteProjectPoolOptions extends INodeSqliteOptions {
  /**
   * Directory for per-project `.sqlite` files, or `':memory:'` (default) for in-memory databases.
   */
  readonly directory?: string;
}

const SAFE_PROJECT_FILENAME_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Per-project `node:sqlite` database pool supporting either a filesystem directory
 * (one WAL-mode `.sqlite` file per project) or isolated `:memory:` databases for tests.
 */
export class NodeSqliteProjectPool {
  private readonly entries = new Map<string, NodeSqliteDatabaseRpc>();

  private readonly directory: string;

  private readonly options: INodeSqliteOptions;

  constructor(options: INodeSqliteProjectPoolOptions = {}) {
    this.directory = options.directory ?? ':memory:';
    this.options = {
      wal: options.wal,
      foreignKeys: options.foreignKeys,
      busyTimeoutMs: options.busyTimeoutMs,
      configurePragmas: options.configurePragmas,
    };
  }

  private static safeProjectFileName(projectId: string): string {
    const sanitized = projectId.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '');
    if (!sanitized || !SAFE_PROJECT_FILENAME_RE.test(sanitized)) {
      throw new SqliteValidationError(
        `Invalid project id for SQLite file pool: ${JSON.stringify(projectId)}`,
        { field: 'projectId' },
      );
    }
    return `${sanitized}.sqlite`;
  }

  pathFor(projectId: string): string {
    if (this.directory === ':memory:') return ':memory:';
    return path.join(this.directory, NodeSqliteProjectPool.safeProjectFileName(projectId));
  }

  rpcFor(projectId: string): NodeSqliteDatabaseRpc {
    let rpc = this.entries.get(projectId);
    if (!rpc) {
      const location = this.pathFor(projectId);
      if (location !== ':memory:') {
        fs.mkdirSync(this.directory, { recursive: true });
      }
      rpc = new NodeSqliteDatabaseRpc(location, this.options);
      this.entries.set(projectId, rpc);
    }
    return rpc;
  }

  sqlFor(projectId: string): NodeSqliteDatabase {
    return this.rpcFor(projectId).sqlDatabase;
  }

  grantFor(projectId: string): () => NodeSqliteDatabaseRpc {
    return () => this.rpcFor(projectId);
  }

  close(projectId: string): void {
    const rpc = this.entries.get(projectId);
    if (!rpc) return;
    rpc.close();
    this.entries.delete(projectId);
  }

  closeAll(): void {
    for (const rpc of this.entries.values()) {
      rpc.close();
    }
    this.entries.clear();
  }
}
