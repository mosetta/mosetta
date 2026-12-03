// Private local content manager backed by its own SQLite file, physically separate from app DATABASE.
import { createContentSchemas } from '@mosetta/content';
import type { TContentKind, IContentMutationTarget, IContentReuseInput, IModuleDescriptor, TContentCommand } from '@mosetta/content';
import type { ISiteIconAsk } from '@mosetta/content/siteIconMutations';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import type { IContentEnv } from '@mosetta/server/devContent';
import { DevContentCommands } from './devContentCommands';
import { readDevPublicCatalog } from './devCatalogReader';
import { listManagedObjects, readManagedObject } from './devContentManagedStorage';
import type { IManagedListEntry, IManagedReadResult } from './devContentManagedStorage';
import {
  bootstrapDevSession,
  resolveDevSessionContext,
  revokeDevSession,
  validateContentPrincipal,
} from './devContentSessions';
import type { IDevContentPersistence, IState } from './devContentTransport';
import { DevIconObjects } from './devIconObjects';
import { DevProjectMemory } from './devMemory';
import type { TDevProjectMemoryCommand } from './devMemory';
import type { IFetcher } from './diskFetcher';
import { DevContentFailure, DevProjectMemoryFailure } from './errors';
import type { ISqlStorage } from './nodeSqlStorage';

export type { IManagedListEntry, IManagedReadResult };

export const DEV_CONTENT_PROFILE = 'managed-local-v1';

export type TDevContentCommand
  = | TContentCommand
    | { readonly action: 'publishedPrefabs'; readonly input: IContentReuseInput };

export interface IDevContentPrincipal {
  readonly session: string;
  readonly expiresAtMs: number;
  readonly root: string;
}

export interface IDevContentEnv extends IContentEnv {
  readonly DEV_CONTENT_PROFILE?: string;
  readonly DEV_CONTENT_ROOT?: string;
  readonly DEV_CONTENT_BOOTSTRAP?: string;
  readonly DEV_CONTENT_BOOTSTRAP_EXPIRES?: string;
  readonly DEV_CONTENT_PROJECT?: DevContentProject;
  readonly DEFAULT_PROVIDER_ORIGIN?: string;
  readonly FILES?: IFetcher;
  readonly DEV_APP_ROOT?: string;
}

export interface IDevContentCallbackProps {
  readonly origin: string;
  readonly principal: IDevContentPrincipal;
}

const CONTENT_SCHEMA_SQL = 'CREATE TABLE IF NOT EXISTS dev_content_state (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS dev_content_sessions (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS dev_content_bootstrap (hash TEXT PRIMARY KEY);';

/** Private local content manager backed by its own SQLite file, physically separate from app DATABASE. */
export class DevContentProject {
  private readonly commands: DevContentCommands;

  private readonly iconObjects: DevIconObjects;

  private readonly memory: DevProjectMemory;

  private readonly ready: Promise<void>;

  private principal: IDevContentPrincipal | null = null;

  private tail: Promise<unknown> = Promise.resolve();

  private readonly activeOps = new Set<Promise<unknown>>();

  private closed = false;

  private closePromise: Promise<void> | null = null;

  constructor(private readonly storage: ISqlStorage, private readonly env: IDevContentEnv) {
    if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE || !/^[a-f0-9]{64}$/.test(env.DEV_CONTENT_ROOT ?? '')) {
      throw new DevContentFailure(503, 'LOCAL_PROFILE_REQUIRED');
    }
    this.storage.sql.exec(CONTENT_SCHEMA_SQL);
    const sql = this.storage.sql;
    const persistence: IDevContentPersistence = {
      read: () => {
        if (this.closed) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNAVAILABLE');
        const row = sql.exec<{ json: string }>('SELECT json FROM dev_content_state WHERE id = 1').toArray()[0];
        return row ? JSON.parse(row.json) as IState : null;
      },
      write: (value) => {
        if (this.closed) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNAVAILABLE');
        sql.exec('INSERT INTO dev_content_state (id,json) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET json = excluded.json', JSON.stringify(value));
      },
    };
    const catalogue = {
      descriptors: async (refs?: readonly string[]): Promise<IModuleDescriptor[]> => {
        this.check();
        const loaded = await readDevPublicCatalog(env.FILES, refs);
        if (!loaded) throw new DevContentFailure(503, 'LOCAL_CATALOGUE_UNAVAILABLE');
        return loaded;
      },
    };
    const check = () => this.check();
    this.iconObjects = new DevIconObjects(this.storage, check);
    const commands = new DevContentCommands(
      persistence,
      env.DEV_CONTENT_ROOT!,
      { ...env, iconObjects: this.iconObjects },
      createContentSchemas(serverSchemaBuilder),
      catalogue,
      check,
    );
    this.commands = commands;
    this.memory = new DevProjectMemory(this.storage, env.DEV_CONTENT_ROOT!, () => {
      if (!this.principal || !/^[a-f0-9]{64}$/.test(this.principal.session)) {
        throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
      }
      this.check();
    }, () => commands.assertQuiescent());
    this.ready = (async () => {
      this.principal = { session: 'initial-inventory', root: env.DEV_CONTENT_ROOT!, expiresAtMs: Number.MAX_SAFE_INTEGER };
      try {
        if (this.closed) return;
        await commands.initialize();
      } catch (error) {
        if (this.closed) return;
        if (!(error instanceof DevContentFailure) || error.status !== 503) throw error;
      } finally {
        this.principal = null;
      }
    })();
    // Prevent an unhandled rejection if initialization fails before any caller awaits `ready` or `close()`.
    void this.ready.catch(() => undefined);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      await this.ready.catch(() => undefined);
      await this.tail.catch(() => undefined);
      await Promise.allSettled([...this.activeOps]);
      this.storage.close();
    })();
    return this.closePromise;
  }

  private track<T>(run: () => Promise<T> | T): Promise<T> {
    const op = (async () => {
      await this.ready;
      return run();
    })();
    this.activeOps.add(op);
    void op.finally(() => {
      this.activeOps.delete(op);
    }).catch(() => undefined);
    return op;
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private check(): void {
    if (this.closed) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNAVAILABLE');
    validateContentPrincipal(this.storage, this.env.DEV_CONTENT_ROOT, this.principal);
  }

  authorize(principal: IDevContentPrincipal): Promise<boolean> {
    return this.track(() => {
      if (this.closed) return false;
      try {
        validateContentPrincipal(this.storage, this.env.DEV_CONTENT_ROOT, principal);
        return true;
      } catch {
        // safe: invalid/expired principal returns false rather than throwing.
        return false;
      }
    });
  }

  bootstrap(key: string): Promise<{ cookie: string; expiresAtMs: number } | { error: { status: number; code: string } }> {
    return this.track(() => (
      this.closed
        ? { error: { status: 503, code: 'LOCAL_CONTENT_UNAVAILABLE' } }
        : bootstrapDevSession(this.storage, this.env, key)
    ));
  }

  context(cookie: string | null, verifiedWrite: boolean): Promise<IDevContentPrincipal | null> {
    return this.track(() => (
      this.closed
        ? null
        : resolveDevSessionContext(this.storage, this.env.DEV_CONTENT_ROOT!, { cookie, verifiedWrite })
    ));
  }

  private runGuardedStatus(
    principal: IDevContentPrincipal,
    fallbackCode: string,
    run: () => Promise<unknown>,
  ): Promise<{ status: number; body: unknown }> {
    return this.enqueue(async () => {
      await this.ready;
      if (this.closed) return { status: 503, body: { error: { code: 'LOCAL_CONTENT_UNAVAILABLE' } } };
      this.principal = principal;
      try {
        return { status: 200, body: await run() };
      } catch (error) {
        // fallback: map typed dev content/memory failures to their status/code and unexpected errors to 503.
        const safe = error instanceof DevContentFailure || error instanceof DevProjectMemoryFailure
          ? error
          : new DevContentFailure(503, fallbackCode);
        return { status: safe.status, body: { error: { code: safe.code } } };
      } finally {
        this.principal = null;
      }
    });
  }

  icon(principal: IDevContentPrincipal, ask: ISiteIconAsk): Promise<{ status: number; body: unknown }> {
    return this.runGuardedStatus(principal, 'LOCAL_CONTENT_UNCERTAIN', () => {
      this.check();
      this.memory.assertQuiescent();
      return this.commands.siteIcon(ask);
    });
  }

  command(principal: IDevContentPrincipal, command: TDevContentCommand): Promise<{ status: number; body: unknown }> {
    return this.runGuardedStatus(principal, 'LOCAL_CONTENT_UNAVAILABLE', () => {
      this.check();
      this.memory.assertQuiescent();
      const method = this.commands[command.action] as (input: TDevContentCommand['input']) => Promise<unknown>;
      return method.call(this.commands, command.input);
    });
  }

  projectMemory(principal: IDevContentPrincipal, command: TDevProjectMemoryCommand): Promise<{ status: number; body: unknown }> {
    return this.runGuardedStatus(principal, 'LOCAL_MEMORY_UNAVAILABLE', () => this.memory.command(command));
  }

  revokeSession(principal: IDevContentPrincipal): Promise<{ status: number; body: unknown }> {
    return this.enqueue(async () => {
      await this.ready;
      if (this.closed) return { status: 503, body: { error: { code: 'LOCAL_CONTENT_UNAVAILABLE' } } };
      return revokeDevSession(this.storage, this.env.DEV_CONTENT_ROOT, principal);
    });
  }

  target(kind: TContentKind, name: string): Promise<IContentMutationTarget | null> {
    return this.track(() => {
      if (this.closed) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNAVAILABLE');
      this.memory.assertQuiescent();
      const row = this.storage.sql.exec<{ json: string }>('SELECT json FROM dev_content_state WHERE id = 1').toArray()[0];
      const state = row ? JSON.parse(row.json) as IState : null;
      if (!state?.initialized || state.active) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
      const resource = state.resources.find((one) => one.state === 'live' && one.kind === kind && one.name === name);
      return resource ? { resourceId: resource.resourceId, incarnation: resource.incarnation, accessVersion: resource.accessVersion } : null;
    });
  }

  private managedDeps() {
    return { env: this.env, commands: this.commands, iconObjects: this.iconObjects, memory: this.memory, check: () => this.check() };
  }

  private readRun<T>(run: () => Promise<T>, principal?: IDevContentPrincipal): Promise<T> {
    return this.enqueue(async () => {
      await this.ready;
      if (this.closed) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNAVAILABLE');
      this.principal = principal ?? { session: 'managed-read', root: this.env.DEV_CONTENT_ROOT!, expiresAtMs: Date.now() + 10_000 };
      try {
        this.check();
        this.memory.assertQuiescent();
        return await run();
      } finally {
        this.principal = null;
      }
    });
  }

  previewTarget(principal: IDevContentPrincipal, kind: TContentKind, name: string): Promise<IContentMutationTarget | null> {
    return this.readRun(() => this.commands.target(kind, name), principal);
  }

  readManaged(
    ...[key, etag, principal, expected]: [key: string, etag: string | null, principal?: IDevContentPrincipal, expected?: IContentMutationTarget]
  ): Promise<IManagedReadResult> {
    return this.readRun(() => readManagedObject(this.managedDeps(), { key, etag, expected }), principal);
  }

  publicPublished(): Promise<string[]> {
    return this.readRun(() => this.commands.publicPublished());
  }

  listManaged(prefix: string, principal?: IDevContentPrincipal): Promise<IManagedListEntry[]> {
    return this.readRun(() => listManagedObjects(this.managedDeps(), prefix), principal);
  }
}
