import { SqlBrowserSessionStore } from '@mosetta/auth-service';
import {
  SqlContentManifest, SqlIdentitySessions, SqlProjectResourceCatalogues, SqlProjectRoleStore, SqlRegistry, SqlResourceReadGuard,
} from '@mosetta/tenancy';
import { VpsStorageError } from './errors';
import type { IVpsEmbeddedSql } from './vpsEmbeddedSql';
import { VpsMutableObjects } from './vpsMutableObjects';
import { VpsPermissionIndexes } from './vpsPermissionIndexes';

type THandle = ReturnType<IVpsEmbeddedSql['database']>;
type TSession = Pick<THandle, 'execute'> & {
  runScoped?<T>(work: () => Promise<T>): Promise<T>;
};

const HOST_READS = new Map([...SqlRegistry.lookupStatements, SqlBrowserSessionStore.lookupStatement].map(sql => [sql, 1]));
HOST_READS.set(VpsMutableObjects.manifestLookup, 6);
HOST_READS.set(VpsPermissionIndexes.matchStatement, 1);

const GUARD_READS = new Set([
  SqlIdentitySessions.sessionStatement, SqlIdentitySessions.familyStatement, SqlProjectRoleStore.snapshotStatement, SqlRegistry.userStatement,
  SqlProjectResourceCatalogues.currentStatement, SqlProjectResourceCatalogues.sourceStatement,
  SqlResourceReadGuard.batchStatement, SqlResourceReadGuard.sessionBatchStatement,
  VpsPermissionIndexes.matchStatement, ...SqlContentManifest.entityStatements,
]);
const MAX_PHASES = 32;
const MAX_AGE_MS = 250;
const IDLE_MS = 35;

interface ISeries {
  readonly ready: Promise<TSession>;
  readonly end: () => void;
  readonly drained: Promise<void>;
  readonly deadline: number;
  expires: number;
  phases: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** One exclusive scheduler slot. Only a sequence of known autocommit reads
 * can leave an idle session. No lease, callback or result crosses phases. */
export class VpsGuardLease {
  static isHostRead(sql: string, args: readonly unknown[] | undefined): args is readonly string[] {
    return args !== undefined && HOST_READS.get(sql) === args.length && args.every(value => typeof value === 'string');
  }

  static isConditionalIndexRead(sql: string, args?: readonly unknown[]): boolean {
    if (sql !== VpsMutableObjects.indexLookup || args?.length !== 4) return false;
    const [wildcard, tags, bucket, key] = args;
    // readIndex binds an empty array for an unconditional GET. Keep that full body read independent.
    return (wildcard === 0 || wildcard === 1) && typeof tags === 'string' && tags !== '[]'
      && typeof bucket === 'string' && typeof key === 'string';
  }

  private current?: ISeries;

  constructor(private readonly database: () => THandle) {}

  private start(): ISeries {
    const ready = Promise.withResolvers<TSession>();
    const done = Promise.withResolvers<void>();
    let acquired = false;
    const drained = this.database().withSession(session => {
      acquired = true;
      ready.resolve(session);
      return done.promise;
    });
    // The acquiring caller observes startup failure, the slot owner awaits
    // release even if it was initiated by the idle timer.
    this.current = { ready: ready.promise, drained, end: done.resolve, deadline: performance.now() + MAX_AGE_MS, expires: Infinity, phases: 0 };
    const series = this.current;
    const clear = (): void => {
      if (this.current === series) this.current = undefined;
    };
    void drained.then(clear, () => {
      clear();
      if (!acquired) ready.reject(new VpsStorageError('Registry session unavailable'));
      else console.error('Failed to release a registry session');
    });
    return series;
  }

  async close(): Promise<void> {
    const series = this.current;
    if (!series) return;
    this.current = undefined;
    clearTimeout(series.timer);
    series.end();
    await series.drained;
  }

  // The caller serializes commands and drains them before returning. Run in
  // its async context, even when another request originally opened the slot.
  async run<T>(work: (connection: TSession) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.current && performance.now() >= this.current.expires) await this.close();
    let series = this.current ?? this.start();
    clearTimeout(series.timer);
    let keep = false;
    let pure = true;
    let used = false;
    try {
      let connection = await series.ready;
      if (signal?.aborted) throw new VpsStorageError('Registry session cancelled');
      const run = () => work({
        execute: async (sql, args) => {
          if (!GUARD_READS.has(sql) && !VpsGuardLease.isConditionalIndexRead(sql, args)
            && !VpsGuardLease.isHostRead(sql, args)) {
            pure = false;
            // An unrecognized statement must start on a clean connection,
            // including TEMP, last_insert_rowid() and transaction state.
            if (series.phases) {
              await this.close();
              series = this.start();
              connection = await series.ready;
            }
          }
          used = true;
          try {
            return await connection.execute(sql, args);
          } catch (error) {
            // safe: discard the session even if the caller handles the error.
            pure = false;
            throw error;
          }
        },
      });
      const result = await (connection.runScoped ? connection.runScoped(run) : run());
      series.phases++;
      keep = pure && used && !signal?.aborted && series.phases < MAX_PHASES && performance.now() < series.deadline;
      return result;
    } finally {
      if (keep) {
        series.expires = Math.min(series.deadline, performance.now() + IDLE_MS);
        series.timer = setTimeout(() => {
          series.expires = 0;
          series.end();
        }, Math.max(0, series.expires - performance.now()));
      } else await this.close();
    }
  }
}
