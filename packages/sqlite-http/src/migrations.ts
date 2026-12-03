// Portable SQLite script splitter and idempotent migration runner.
// Handles multi-statement SQLite DDL including CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ... END;
// blocks, nested CASE ... END expressions, line/block comments, and quoted literals/identifiers.
import { Errors } from '@mosetta/core';
import { SqliteMigrationError } from './errors';
import type { IMigration, ISqlDatabase } from './types';

export interface IApplyMigrationsOptions {
  /** Migration ledger table name (defaults to `_mosetta_migrations`). */
  readonly tableName?: string;
  /** Clock returning an ISO 8601 timestamp string (defaults to `() => new Date().toISOString()`). */
  readonly now?: () => string;
}

const SAFE_TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Trigger-aware SQLite script splitter. Splits multi-statement SQLite scripts without
 * breaking inside string literals, quoted identifiers, comments, or
 * `CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ... END;` blocks.
 */
export class SqlScriptSplitter {
  private readonly statements: string[] = [];

  private stmtStart = 0;

  private hasToken = false;

  private headWords: string[] = [];

  private isTrigger = false;

  private blockDepth = 0;

  private index = 0;

  private constructor(private readonly sql: string) {}

  static split(sql: string): string[] {
    return new SqlScriptSplitter(sql).run();
  }

  private static isWordChar(ch: string): boolean {
    const code = ch.charCodeAt(0);
    return (code >= 48 && code <= 57) // 0-9
      || (code >= 65 && code <= 90) // A-Z
      || (code >= 97 && code <= 122) // a-z
      || code === 95; // _
  }

  private static isWhitespace(ch: string): boolean {
    return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
  }

  private run(): string[] {
    while (this.index < this.sql.length) {
      this.step();
    }
    this.flush(this.sql.length);
    return this.statements;
  }

  private step(): void {
    const ch = this.sql[this.index];
    const next = this.sql[this.index + 1];

    if (SqlScriptSplitter.isWhitespace(ch)) {
      this.index += 1;
      return;
    }
    if (ch === '-' && next === '-') {
      this.skipLineComment();
      return;
    }
    if (ch === '/' && next === '*') {
      this.skipBlockComment();
      return;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      this.hasToken = true;
      this.skipQuoted(ch, true);
      return;
    }
    if (ch === '[') {
      this.hasToken = true;
      this.skipQuoted(']', false);
      return;
    }
    this.stepCodeChar(ch);
  }

  private stepCodeChar(ch: string): void {
    if (ch === ';') {
      if (this.blockDepth === 0) {
        this.flush(this.index);
      }
      this.index += 1;
      return;
    }
    if (SqlScriptSplitter.isWordChar(ch)) {
      this.consumeWord();
      return;
    }
    this.hasToken = true;
    this.index += 1;
  }

  private skipLineComment(): void {
    this.index += 2;
    while (this.index < this.sql.length && this.sql[this.index] !== '\n') {
      this.index += 1;
    }
  }

  private skipBlockComment(): void {
    this.index += 2;
    while (
      this.index < this.sql.length
      && !(this.sql[this.index] === '*' && this.sql[this.index + 1] === '/')
    ) {
      this.index += 1;
    }
    this.index = this.index < this.sql.length ? this.index + 2 : this.sql.length;
  }

  private skipQuoted(closeChar: string, doubledEscape: boolean): void {
    this.index += 1;
    while (this.index < this.sql.length) {
      if (this.sql[this.index] === closeChar) {
        if (doubledEscape && this.sql[this.index + 1] === closeChar) {
          this.index += 2;
          continue;
        }
        this.index += 1;
        return;
      }
      this.index += 1;
    }
  }

  private consumeWord(): void {
    const start = this.index;
    while (this.index < this.sql.length && SqlScriptSplitter.isWordChar(this.sql[this.index])) {
      this.index += 1;
    }
    const word = this.sql.slice(start, this.index).toUpperCase();
    this.hasToken = true;
    this.recordHeadWord(word);
    if (this.isTrigger) {
      this.trackTriggerKeyword(word);
    }
  }

  private recordHeadWord(word: string): void {
    if (this.headWords.length >= 3) return;
    this.headWords.push(word);
    const [first, second, third] = this.headWords;
    if (
      first === 'CREATE'
      && (second === 'TRIGGER'
        || ((second === 'TEMP' || second === 'TEMPORARY') && third === 'TRIGGER'))
    ) {
      this.isTrigger = true;
    }
  }

  private trackTriggerKeyword(word: string): void {
    if (word === 'BEGIN' && this.blockDepth === 0) {
      this.blockDepth = 1;
    } else if (word === 'CASE' && this.blockDepth > 0) {
      this.blockDepth += 1;
    } else if (word === 'END' && this.blockDepth > 0) {
      this.blockDepth -= 1;
    }
  }

  private flush(endIndex: number): void {
    if (this.hasToken) {
      const trimmed = this.sql.slice(this.stmtStart, endIndex).trim();
      if (trimmed.length > 0) {
        this.statements.push(trimmed);
      }
    }
    this.stmtStart = endIndex + 1;
    this.hasToken = false;
    this.headWords = [];
    this.isTrigger = false;
    this.blockDepth = 0;
  }
}

/**
 * Applies SQL migrations idempotently in order against any portable `ISqlDatabase`.
 * Each unapplied migration's statements and its ledger entry are committed in one atomic `batch()`.
 */
export class SqlMigrationRunner {
  private readonly tableName: string;

  private readonly now: () => string;

  constructor(options: IApplyMigrationsOptions = {}) {
    const tableName = options.tableName ?? '_mosetta_migrations';
    if (!SAFE_TABLE_NAME_RE.test(tableName)) {
      throw new SqliteMigrationError(`Invalid migration table name: ${tableName}`, {
        status: 400,
        details: { tableName },
      });
    }
    this.tableName = tableName;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  static async apply(
    db: ISqlDatabase,
    migrations: readonly IMigration[],
    options: IApplyMigrationsOptions = {},
  ): Promise<string[]> {
    return await new SqlMigrationRunner(options).apply(db, migrations);
  }

  async apply(db: ISqlDatabase, migrations: readonly IMigration[]): Promise<string[]> {
    const steps = this.uniqueSteps(migrations);
    const ledger = `CREATE TABLE IF NOT EXISTS ${this.tableName} (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`;
    const started = Date.now();
    let attempt = 0;
    for (;;) {
      const known = await this.appliedNames(db);
      const pending = steps.filter((step) => !known.has(step.name));
      if (!pending.length && known.size) return [];
      const statements = [db.prepare(ledger)];
      const owners: (string | undefined)[] = [undefined];
      for (const step of pending) {
        // Claim the name before running its SQL. A concurrent claimant rolls back this entire
        // batch, then re-reads the committed names before deciding which steps are still needed.
        statements.push(db.prepare(`INSERT INTO ${this.tableName} (name, applied_at) VALUES (?, ?)`).bind(step.name, this.now()));
        owners.push(step.name);
        for (const sql of SqlScriptSplitter.split(step.sql)) {
          if (/^(?:(?:\s+)|(?:--[^\n]*(?:\n|$))|(?:\/\*[\s\S]*?\*\/))*(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(sql)) {
            throw new SqliteMigrationError('A migration cannot control its enclosing transaction', { migrationName: step.name, status: 400 });
          }
          statements.push(db.prepare(sql));
          owners.push(step.name);
        }
      }
      try {
        await db.batch(statements);
        return pending.map((step) => step.name);
      } catch (caught) {
        const error = Errors.toError(caught) as Error & { code?: string; statementIndex?: number };
        if (/BUSY|LOCKED|database (?:table )?is locked/i.test(`${error.code ?? ''} ${error.message}`) && Date.now() - started < 10_000) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(20 * 2 ** attempt++, 250)));
          continue;
        }
        const committed = await this.appliedNames(db);
        if (pending.some((step) => committed.has(step.name))) continue;
        const name = error.statementIndex === undefined ? undefined : owners[error.statementIndex];
        throw new SqliteMigrationError(`Failed to apply migration${name ? ` "${name}"` : ' list'}: ${error.message}`, {
          migrationName: name, parentError: error,
        });
      }
    }
  }

  private uniqueSteps(migrations: readonly IMigration[]): IMigration[] {
    const unique = new Map<string, IMigration>();
    for (const step of migrations) {
      if (!step.name?.trim()) throw new SqliteMigrationError('Migration name must be a non-empty string', { status: 400 });
      if (!unique.has(step.name)) unique.set(step.name, step);
    }
    return [...unique.values()];
  }

  private async appliedNames(db: ISqlDatabase): Promise<Set<string>> {
    const table = await db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').bind('table', this.tableName).first();
    if (!table) return new Set();
    const rows = await db.prepare(`SELECT name FROM ${this.tableName}`).all<{ name: string }>();
    return new Set(rows.results.map((row) => row.name));
  }
}
