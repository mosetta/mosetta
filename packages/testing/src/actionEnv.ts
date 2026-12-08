import { Errors } from '@mosetta/core';
import { PROJECT_ACCESS_HEADER } from '@mosetta/server-action/access';
import type { IProjectAccessContext } from '@mosetta/server-action/access';
import {
  BLOCK_HEADER,
  DESCRIBE_HEADER,
  HostContextCodec,
  IDENTITY_HEADER,
  ServerActionToken,
  SITE_HEADER,
} from '@mosetta/server-action/core';
import type { IServerActionError } from '@mosetta/server-action/core';
import { databaseOf } from '@mosetta/server-action/server';
import type {
  IBlock,
  ICaller,
  IDatabase,
  IDatabaseRpc,
  IIsolateContext,
  IMigration,
  IModuleDescription,
  IServerActionIsolateEnv,
  IServerSide,
} from '@mosetta/server-action/server';
import { TestingError } from './errors';
import { SqliteMemoryDatabase } from './sqliteMemory';

export interface IActionTestEnvOptions {
  readonly migrations?: readonly IMigration[];
  readonly secrets?: Readonly<Record<string, string>>;
  readonly caller?: ICaller | null;
  readonly block?: Partial<IBlock> | null;
  readonly projectAccess?: IProjectAccessContext | null;
  readonly origin?: string;
  readonly database?: IDatabaseRpc | SqliteMemoryDatabase | null;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface IInvokeActionOptions {
  readonly caller?: ICaller | null;
  readonly block?: Partial<IBlock> | null;
  readonly projectAccess?: IProjectAccessContext | null;
  readonly headers?: Readonly<Record<string, string>>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface IActionInvocationResult<TOutput> {
  readonly status: number;
  readonly ok: boolean;
  readonly data: TOutput | undefined;
  readonly error: IServerActionError | undefined;
  readonly response: Response;
}

export interface IOneShotActionOptions<TInput extends object, TOutput> extends IActionTestEnvOptions {
  readonly serverSide: IServerSide;
  readonly action: ServerActionToken<TInput, TOutput> | string;
  readonly input?: TInput;
  readonly signal?: AbortSignal;
}

const DEFAULT_ORIGIN = 'https://test.mosetta.local';
const DEFAULT_BLOCK: IBlock = {
  page: 'home',
  node: 'block-1',
  reference: '@test/app@0.0.1/tile',
  settings: {},
  draft: false,
};

function resolveBlock(base: IBlock | null, override: Partial<IBlock> | null | undefined): IBlock | null {
  if (override === undefined) return base;
  if (override === null) return null;
  const seed = base ?? DEFAULT_BLOCK;
  return {
    page: override.page ?? seed.page,
    node: override.node ?? seed.node,
    reference: override.reference ?? seed.reference,
    settings: override.settings ?? seed.settings,
    draft: override.draft ?? seed.draft,
  };
}

function resolveActionName<TInput extends object, TOutput>(action: ServerActionToken<TInput, TOutput> | string): string {
  return typeof action === 'string' ? action : action.actionName;
}

function resolveDatabaseBinding(database: IActionTestEnvOptions['database']): {
  readonly sqlite: SqliteMemoryDatabase | null;
  readonly rpc: IDatabaseRpc | null;
  readonly ownsSqlite: boolean;
} {
  if (database === null) return { sqlite: null, rpc: null, ownsSqlite: false };
  if (database instanceof SqliteMemoryDatabase) return { sqlite: database, rpc: database, ownsSqlite: false };
  if (database) return { sqlite: null, rpc: database, ownsSqlite: false };
  const mem = new SqliteMemoryDatabase(':memory:');
  return { sqlite: mem, rpc: mem, ownsSqlite: true };
}

async function parseActionResponse<TOutput>(response: Response): Promise<IActionInvocationResult<TOutput>> {
  const raw = await response.text();
  let parsed: unknown;
  if (raw.length > 0) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      // fallback: non-JSON action responses are surfaced via raw error text when non-2xx
      parsed = undefined;
    }
  }
  if (response.ok) {
    return { status: response.status, ok: true, data: parsed as TOutput, error: undefined, response };
  }
  const errorObj = (parsed as { error?: IServerActionError } | undefined)?.error;
  return {
    status: response.status,
    ok: false,
    data: undefined,
    error: errorObj ?? {
      code: `SERVER_ACTION_HTTP_${response.status}`,
      message: raw.trim().slice(0, 300) || response.statusText,
    },
    response,
  };
}

/**
 * Isolated test harness for Mosetta `ServerAction` modules backed by real in-memory SQLite,
 * per-test secrets, caller identity, block context, and real Zod/authorization execution.
 */
export class ActionTestEnv {
  readonly db: IDatabase;

  readonly sqlite: SqliteMemoryDatabase | null;

  private readonly databaseRpc: IDatabaseRpc | null;

  private readonly ownsSqlite: boolean;

  private readonly secretsMap = new Map<string, string>();

  private readonly defaults: {
    readonly caller: ICaller | null;
    readonly block: IBlock | null;
    readonly projectAccess: IProjectAccessContext | null;
    readonly origin: string;
    readonly headers: Readonly<Record<string, string>>;
  };

  private disposed = false;

  constructor(private readonly serverSide: IServerSide, options: IActionTestEnvOptions = {}) {
    const resolvedDb = resolveDatabaseBinding(options.database);
    this.sqlite = resolvedDb.sqlite;
    this.databaseRpc = resolvedDb.rpc;
    this.ownsSqlite = resolvedDb.ownsSqlite;
    this.db = databaseOf(this.databaseRpc);
    for (const [key, value] of Object.entries(options.secrets ?? {})) this.secretsMap.set(key, value);
    this.defaults = {
      caller: options.caller ?? null,
      block: options.block === undefined ? null : resolveBlock(null, options.block),
      projectAccess: options.projectAccess ?? null,
      origin: options.origin ?? DEFAULT_ORIGIN,
      headers: options.headers ?? {},
    };
  }

  /** Sets or deletes a secret available through `SECRETS_TOKEN` for subsequent calls. */
  setSecret(name: string, value: string | null): void {
    this.ensureActive();
    if (value === null) {
      this.secretsMap.delete(name);
    } else {
      this.secretsMap.set(name, value);
    }
  }

  /** Applies SQL migrations to the test SQLite database and returns newly applied migration names. */
  async migrate(migrations: readonly IMigration[]): Promise<readonly string[]> {
    this.ensureActive();
    const { applied } = await this.db.migrate(migrations);
    return applied;
  }

  /** Executes a `ServerAction` through the full Mosetta validation, authorization, and DI pipeline. */
  async invoke<TInput extends object = Record<string, unknown>, TOutput = unknown>(
    action: ServerActionToken<TInput, TOutput> | string,
    input?: TInput,
    overrides: IInvokeActionOptions = {},
  ): Promise<IActionInvocationResult<TOutput>> {
    this.ensureActive();
    const request = this.buildActionRequest(resolveActionName(action), input, overrides);
    const env = this.buildIsolateEnv(overrides.secrets);
    const pending: Promise<unknown>[] = [];
    const ctx: IIsolateContext = {
      waitUntil: (work) => {
        pending.push(work);
      },
    };

    const response = await this.serverSide.fetch(request, env, ctx);
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
    return parseActionResponse<TOutput>(response);
  }

  /** Returns the module's self-description (`x-mosetta-describe: 1`). */
  async describe(): Promise<IModuleDescription> {
    this.ensureActive();
    const request = new Request(`${this.defaults.origin}/_mosetta/describe`, {
      method: 'GET',
      headers: { [DESCRIBE_HEADER]: '1' },
    });
    const response = await this.serverSide.fetch(request, this.buildIsolateEnv());
    return (await response.json()) as IModuleDescription;
  }

  /** Closes the owned in-memory SQLite database. Safe to call more than once. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.ownsSqlite) {
      this.sqlite?.close();
    }
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  private ensureActive(): void {
    if (this.disposed) {
      throw new TestingError('TESTING_DISPOSED', 'ActionTestEnv has already been disposed.');
    }
  }

  private buildActionRequest(actionName: string, input: unknown, overrides: IInvokeActionOptions): Request {
    const headers = new Headers(this.defaults.headers);
    for (const [key, value] of Object.entries(overrides.headers ?? {})) headers.set(key, value);
    headers.set('content-type', 'application/json');
    headers.set(SITE_HEADER, HostContextCodec.encodeSite({ origin: this.defaults.origin }));

    const caller = overrides.caller === undefined ? this.defaults.caller : overrides.caller;
    if (caller) headers.set(IDENTITY_HEADER, JSON.stringify(caller));

    const block = resolveBlock(this.defaults.block, overrides.block);
    if (block) headers.set(BLOCK_HEADER, HostContextCodec.encodeBlock(block));

    const projectAccess = overrides.projectAccess === undefined ? this.defaults.projectAccess : overrides.projectAccess;
    if (projectAccess) headers.set(PROJECT_ACCESS_HEADER, JSON.stringify(projectAccess));

    return new Request(`${this.defaults.origin}/_mosetta/action/${encodeURIComponent(actionName)}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(input ?? {}),
      signal: overrides.signal,
    });
  }

  private buildIsolateEnv(extraSecrets?: Readonly<Record<string, string>>): IServerActionIsolateEnv {
    const secrets = new Map(this.secretsMap);
    for (const [key, value] of Object.entries(extraSecrets ?? {})) secrets.set(key, value);
    return {
      PROVIDER_ORIGIN: this.defaults.origin,
      DATABASE: this.databaseRpc ?? undefined,
      SECRETS: { get: (name: string) => Promise.resolve(secrets.get(name) ?? null) },
    };
  }
}

/** Creates an isolated `ActionTestEnv` and applies any initial SQL migrations. */
export async function createActionTestEnv(
  serverSide: IServerSide,
  options: IActionTestEnvOptions = {},
): Promise<ActionTestEnv> {
  const env = new ActionTestEnv(serverSide, options);
  if (options.migrations?.length) {
    try {
      await env.migrate(options.migrations);
    } catch (caught) {
      env.dispose();
      throw Errors.toError(caught);
    }
  }
  return env;
}

/** Runs a single `ServerAction` invocation in a fresh isolated environment and disposes it afterward. */
export async function invokeAction<TInput extends object = Record<string, unknown>, TOutput = unknown>(
  options: IOneShotActionOptions<TInput, TOutput>,
): Promise<IActionInvocationResult<TOutput>> {
  const env = await createActionTestEnv(options.serverSide, options);
  try {
    return await env.invoke(options.action, options.input, { signal: options.signal });
  } finally {
    env.dispose();
  }
}
