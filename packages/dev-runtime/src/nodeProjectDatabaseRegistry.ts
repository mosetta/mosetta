import fs from 'node:fs';
import path from 'node:path';
import { Errors } from '@mosetta/core';
import { DevSqlError } from './errors';
import { NodeProjectDatabase } from './nodeProjectDatabase';

/** Multi-site Node hosts keep each project's databases beside the primary registry. */
export class NodeProjectDatabaseRegistry {
  private readonly databases = new Map<string, NodeProjectDatabase>();

  constructor(private readonly databaseDir: string) {}

  private static fileName(kind: 'app' | 'internal', projectId: string): string {
    // Never accept a path or a case alias on case-insensitive filesystems.
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(projectId)) {
      throw new DevSqlError('INVALID_SQL_PARAM', 'Invalid local project database identifier');
    }
    return `${kind}-${projectId}.sqlite`;
  }

  private open(fileName: string): NodeProjectDatabase {
    let database = this.databases.get(fileName);
    if (!database) {
      database = new NodeProjectDatabase(this.databaseDir, { fileName });
      this.databases.set(fileName, database);
    }
    return database;
  }

  app(projectId: string): NodeProjectDatabase {
    return this.open(NodeProjectDatabaseRegistry.fileName('app', projectId));
  }

  internal(projectId: string): NodeProjectDatabase {
    return this.open(NodeProjectDatabaseRegistry.fileName('internal', projectId));
  }

  destroyProjectDatabases(projectId: string): Promise<void> {
    try {
      // Do not yield between evicting an open handle and removing the files it used.
      for (const kind of ['internal', 'app'] as const) {
        const fileName = NodeProjectDatabaseRegistry.fileName(kind, projectId);
        this.databases.get(fileName)?.close();
        this.databases.delete(fileName);
        if (this.databaseDir === ':memory:') continue;
        // A previous process may have crashed with uncheckpointed data in a sidecar.
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
          fs.rmSync(path.join(this.databaseDir, fileName + suffix), { force: true });
        }
      }
      return Promise.resolve();
    } catch (caught) {
      return Promise.reject(caught instanceof DevSqlError
        ? caught
        : new DevSqlError('DATABASE_DELETE_FAILED', 'Could not remove local project database', Errors.toError(caught)));
    }
  }

  close(): void {
    for (const database of this.databases.values()) database.close();
    this.databases.clear();
  }
}
