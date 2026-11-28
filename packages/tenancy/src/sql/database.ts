import { Errors } from '@mosetta/core';

export interface ISqlStatement {
  bind(...values: unknown[]): ISqlStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes?: number } }>;
}

export interface ISqlDatabase {
  prepare(sql: string): ISqlStatement;
  /** the statements in one transaction: all apply, or none */
  batch(statements: ISqlStatement[]): Promise<{ meta: { changes?: number } }[]>;
}

/** Shared SQL result metadata and error-classification helpers. */
export class SqlHelpers {
  static changed(result: { meta: { changes?: number } }): number {
    return Number(result.meta.changes ?? 0);
  }

  /** Recognizes a unique-constraint failure across SQLite/D1 and Postgres adapters. */
  static isUniqueViolation(error: unknown): boolean {
    return /unique/i.test(Errors.toError(error).message);
  }
}
