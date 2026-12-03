// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./cloudflareWorkers.d.ts" />
import { DurableObject } from 'cloudflare:workers';
import { createContentSchemas } from '@mosetta/content';
import type { TContentKind, IContentMutationTarget, IModuleDescriptor } from '@mosetta/content';
import { parseContentPath } from '@mosetta/content/policy';
import type { ISiteIconAsk } from '@mosetta/content/siteIconMutations';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import { DevContentCommands } from './devContentEngine';
import { readWorkerdPublicCatalog } from './devCatalogReader';
import { DevContentSessions } from './devContentSessions';
import type { TBootstrapResult } from './devContentSessions';
import { DevDiskTransport, isManagedContentKind } from './devContentTransport';
import { DEV_CONTENT_PROFILE } from './devContentTypes';
import type {
  IDevContentEnv,
  IDevContentPersistence,
  IDevContentPrincipal,
  IDevContentState,
  IDevManagedListItem,
  IDevManagedReadResult,
  IDevProjectReply,
  TDevContentCommand,
} from './devContentTypes';
import { DevIconObjects } from './devIconObjects';
import { DevProjectMemory } from './devProjectMemory';
import type { TDevProjectMemoryCommand } from './devProjectMemory';
import { isHex64, isIconObjectKey, quotedSha256, utf8ByteLength } from './devShared';
import { DevContentFailure, DevProjectMemoryFailure } from './errors';

const SCHEMA_SQL = 'CREATE TABLE IF NOT EXISTS dev_content_state (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL); CREATE TABLE IF NOT EXISTS dev_content_sessions (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS dev_content_bootstrap (hash TEXT PRIMARY KEY);';
const MANAGED_READ_TTL_MS = 10_000;

interface IRunReplyOptions {
  readonly principal: IDevContentPrincipal;
  readonly fallbackCode: string;
  readonly checkQuiescent?: boolean;
  readonly allowMemoryFailure?: boolean;
  readonly execute: () => Promise<unknown>;
}

/** A private workerd actor in its own persistent directory, physically separate from app DATABASE. */
export class DevContentProject extends DurableObject<IDevContentEnv> {
  private readonly commands: DevContentCommands;

  private readonly iconObjects: DevIconObjects;

  private readonly memory: DevProjectMemory;

  private readonly sessions: DevContentSessions;

  private readonly ready: Promise<void>;

  private principal: IDevContentPrincipal | null = null;

  private tail: Promise<unknown> = Promise.resolve();

  constructor(ctx: unknown, env: IDevContentEnv) {
    super(ctx, env);
    if (env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE || !isHex64(env.DEV_CONTENT_ROOT ?? '')) {
      throw new DevContentFailure(503, 'LOCAL_PROFILE_REQUIRED');
    }
    this.ctx.storage.sql.exec(SCHEMA_SQL);
    this.sessions = new DevContentSessions(this.ctx.storage, env);
    const persistence: IDevContentPersistence = {
      read: () => this.readState(),
      write: (value) => {
        this.ctx.storage.sql.exec(
          'INSERT INTO dev_content_state (id,json) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET json = excluded.json',
          JSON.stringify(value),
        );
      },
    };
    const catalogue = {
      descriptors: async (refs?: readonly string[]): Promise<IModuleDescriptor[]> => {
        this.check();
        const loaded = await readWorkerdPublicCatalog(env.FILES, refs);
        if (!loaded) throw new DevContentFailure(503, 'LOCAL_CATALOGUE_UNAVAILABLE');
        return loaded;
      },
    };
    this.iconObjects = new DevIconObjects(this.ctx.storage, () => this.check());
    this.commands = new DevContentCommands(
      persistence,
      env.DEV_CONTENT_ROOT!,
      { ...env, iconObjects: this.iconObjects },
      createContentSchemas(serverSchemaBuilder),
      catalogue,
      () => this.check(),
    );
    this.memory = new DevProjectMemory(
      this.ctx.storage,
      env.DEV_CONTENT_ROOT!,
      () => {
        if (!this.principal || !isHex64(this.principal.session)) {
          throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
        }
        this.check();
      },
      () => this.commands.assertQuiescent(),
    );
    // Initialization is an explicit server profile operation, not a caller-authorized mutation.
    this.ready = this.ctx.blockConcurrencyWhile(async () => {
      this.principal = { session: 'initial-inventory', root: env.DEV_CONTENT_ROOT!, expiresAtMs: Number.MAX_SAFE_INTEGER };
      try {
        await this.commands.initialize();
      } catch (error) {
        // Retained uncertain state still fences every domain; session revocation stays available.
        if (!(error instanceof DevContentFailure) || error.status !== 503) throw error;
      } finally {
        this.principal = null;
      }
    });
  }

  private readState(): IDevContentState | null {
    const row = this.ctx.storage.sql.exec<{ json: string }>('SELECT json FROM dev_content_state WHERE id = 1').toArray()[0];
    return row ? JSON.parse(row.json) as IDevContentState : null;
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private check(): void {
    this.sessions.validate(this.principal);
  }

  private runReply(options: IRunReplyOptions): Promise<IDevProjectReply> {
    return this.enqueue(async () => {
      await this.ready;
      this.principal = options.principal;
      try {
        if (options.checkQuiescent) {
          this.check();
          this.memory.assertQuiescent();
        }
        return { status: 200, body: await options.execute() };
      } catch (error) {
        // fallback: actor replies serialize known failures cleanly without crashing RPC callers
        const known = error instanceof DevContentFailure || (options.allowMemoryFailure && error instanceof DevProjectMemoryFailure);
        const safe = known ? error : new DevContentFailure(503, options.fallbackCode);
        return { status: safe.status, body: { error: { code: safe.code } } };
      } finally {
        this.principal = null;
      }
    });
  }

  async authorize(principal: IDevContentPrincipal): Promise<boolean> {
    await this.ready;
    try {
      this.sessions.validate(principal);
      return true;
    } catch {
      // safe: authorization check reports invalid or expired principals as false
      return false;
    }
  }

  async bootstrap(key: string): Promise<TBootstrapResult> {
    await this.ready;
    return this.sessions.bootstrap(key);
  }

  async context(cookie: string | null, verifiedWrite: boolean): Promise<IDevContentPrincipal | null> {
    await this.ready;
    return this.sessions.context(cookie, verifiedWrite);
  }

  icon(principal: IDevContentPrincipal, ask: ISiteIconAsk): Promise<IDevProjectReply> {
    return this.runReply({
      principal,
      fallbackCode: 'LOCAL_CONTENT_UNCERTAIN',
      checkQuiescent: true,
      execute: () => this.commands.siteIcon(ask),
    });
  }

  command(principal: IDevContentPrincipal, command: TDevContentCommand): Promise<IDevProjectReply> {
    return this.runReply({
      principal,
      fallbackCode: 'LOCAL_CONTENT_UNAVAILABLE',
      checkQuiescent: true,
      execute: () => (this.commands[command.action] as (input: TDevContentCommand['input']) => Promise<unknown>).call(this.commands, command.input),
    });
  }

  projectMemory(principal: IDevContentPrincipal, command: TDevProjectMemoryCommand): Promise<IDevProjectReply> {
    return this.runReply({
      principal,
      fallbackCode: 'LOCAL_MEMORY_UNAVAILABLE',
      allowMemoryFailure: true,
      execute: () => this.memory.command(command),
    });
  }

  revokeSession(principal: IDevContentPrincipal): Promise<IDevProjectReply> {
    return this.enqueue(async () => {
      await this.ready;
      return this.sessions.revoke(principal);
    });
  }

  async target(kind: TContentKind, name: string): Promise<IContentMutationTarget | null> {
    await this.ready;
    this.memory.assertQuiescent();
    // Called only by the already authenticated raw read adapter; this method exposes no bytes.
    const state = this.readState();
    if (!state?.initialized || state.active) throw new DevContentFailure(503, 'LOCAL_CONTENT_UNCERTAIN');
    const resource = state.resources.find((one) => one.state === 'live' && one.kind === kind && one.name === name);
    return resource ? { resourceId: resource.resourceId, incarnation: resource.incarnation, accessVersion: resource.accessVersion } : null;
  }

  /** Private actor reads serialize bytes and their authoritative tuple with every local mutation. */
  private readRun<T>(run: () => Promise<T>, principal?: IDevContentPrincipal): Promise<T> {
    return this.enqueue(async () => {
      await this.ready;
      this.principal = principal ?? { session: 'managed-read', root: this.env.DEV_CONTENT_ROOT!, expiresAtMs: Date.now() + MANAGED_READ_TTL_MS };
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
  ): Promise<IDevManagedReadResult> {
    return this.readRun(async () => {
      if (isIconObjectKey(key)) {
        this.commands.assertQuiescent();
        this.memory.assertQuiescent();
        const body = await new DevDiskTransport({ env: { ...this.env, iconObjects: this.iconObjects }, check: () => this.check() }).bytes(key);
        if (body === null) return { status: 404, body: null };
        const actual = await quotedSha256(body);
        return { status: etag === actual ? 304 : 200, body: etag === actual ? null : body, etag: actual };
      }
      const parsed = parseContentPath(key);
      if (!parsed || !('name' in parsed) || !isManagedContentKind(parsed.kind)) {
        throw new DevContentFailure(403, 'UNMANAGED_CONTENT');
      }
      const target = await this.commands.target(parsed.collection, parsed.name);
      if (!target || (expected && JSON.stringify(target) !== JSON.stringify(expected))) {
        return { status: 404, body: null };
      }
      const body = await new DevDiskTransport({ env: this.env, check: () => this.check() }).bytes(key);
      if (body === null) return { status: 404, body: null };
      const actual = await quotedSha256(body);
      return { status: etag === actual ? 304 : 200, body: etag === actual ? null : body, etag: actual, target };
    }, principal);
  }

  publicPublished(): Promise<string[]> {
    return this.readRun(() => this.commands.publicPublished());
  }

  listManaged(prefix: string, principal?: IDevContentPrincipal): Promise<IDevManagedListItem[]> {
    return this.readRun(async () => {
      const result: IDevManagedListItem[] = [];
      const disk = new DevDiskTransport({ env: this.env, check: () => this.check() });
      for (const key of await disk.keys(prefix)) {
        const parsed = parseContentPath(key);
        if (!parsed || !('name' in parsed) || !isManagedContentKind(parsed.kind)) continue;
        const target = await this.commands.target(parsed.collection, parsed.name);
        if (!target) continue;
        const bytes = await disk.bytes(key);
        if (bytes === null) continue;
        result.push({ Key: key, Size: utf8ByteLength(bytes), ETag: await quotedSha256(bytes), Target: target });
      }
      return result;
    }, principal);
  }
}
