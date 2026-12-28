import { IdentityError, IdentityRedirects, IdentitySecrets } from '@mosetta/identity';
import type { ISqlDatabase } from '@mosetta/tenancy';
import { AuthHttpProtocol } from '../http/httpProtocol';
import type { IIdentityRuntime } from '../http/runtime';
import { IdentityReplies } from '../transport/transport';
import { MemoryAccountAttemptStorage, SqlAccountAttemptStorage } from './accountProgram';
import { BrowserSessionController } from './browserSessionController';
import { MemoryBrowserSessionSlotStorage } from './browserSessionMemorySlot';
import { SESSION_LOOKUP_SQL, SqlBrowserSessionSlot } from './browserSessionSqlSlot';
import { BROWSER_LOGIN_SCHEMA, BROWSER_SESSION_SCHEMA } from './browserSessionTypes';
import type {
  IBrowserLoginRow,
  IBrowserSessionBinding,
  IBrowserSessionControllerOptions,
  IBrowserSessionRevokeResult,
  IBrowserSessionRow,
  IBrowserSessionSlotStorage,
  IBrowserSessionStore,
} from './browserSessionTypes';

export {
  BROWSER_LOGIN_SCHEMA,
  BROWSER_SESSION_SCHEMA,
  BrowserSessionController,
  MemoryBrowserSessionSlotStorage,
};
export type {
  IBrowserLoginRow,
  IBrowserSessionBinding,
  IBrowserSessionControllerOptions,
  IBrowserSessionRevokeResult,
  IBrowserSessionRow,
  IBrowserSessionSlotStorage,
  IBrowserSessionStore,
};

/** Portable multi-slot SQL CAS browser session store backed by ISqlDatabase (VPS, Lambda, D1, Node SQLite). */
export class SqlBrowserSessionStore implements IBrowserSessionStore {
  /** @internal The exact read-only statement eligible for a host lookup connection. */
  static readonly lookupStatement = SESSION_LOOKUP_SQL;

  private readonly db: ISqlDatabase;

  private readonly runtimeOf: () => IIdentityRuntime;

  private readonly issuerOriginOf: () => string;

  private readonly options: IBrowserSessionControllerOptions;

  private schemaReady: Promise<void> | null = null;

  private readonly programStorage: SqlAccountAttemptStorage;

  constructor(
    ...args: [
      db: ISqlDatabase,
      runtimeOf: () => IIdentityRuntime,
      issuerOriginOf: () => string,
      options?: IBrowserSessionControllerOptions,
    ]
  ) {
    const [db, runtimeOf, issuerOriginOf, options = {}] = args;
    this.db = db;
    this.runtimeOf = runtimeOf;
    this.issuerOriginOf = issuerOriginOf;
    this.options = options;
    this.programStorage = new SqlAccountAttemptStorage(db);
  }

  ensureSchema(): Promise<void> {
    this.schemaReady ??= (async () => {
      await this.db.prepare(BROWSER_SESSION_SCHEMA).run();
      await this.db.prepare(BROWSER_LOGIN_SCHEMA).run();
      await this.programStorage.ensureSchema();
    })().catch((error: unknown) => {
      this.schemaReady = null;
      throw error;
    });
    return this.schemaReady;
  }

  open(slotId: string): IBrowserSessionBinding {
    const slot = new SqlBrowserSessionSlot({
      db: this.db,
      slotId,
      ensureSchema: () => this.ensureSchema(),
      programStorage: this.programStorage,
    });
    return new BrowserSessionController(slot, this.runtimeOf, this.issuerOriginOf, this.options);
  }
}

/** Pure in-memory store of browser sessions (zero host or SQL dependencies). */
export class MemoryBrowserSessionStore implements IBrowserSessionStore {
  private readonly slots = new Map<string, BrowserSessionController>();

  private readonly programStorage = new MemoryAccountAttemptStorage();

  constructor(
    private readonly runtimeOf: () => IIdentityRuntime,
    private readonly issuerOriginOf: () => string,
    private readonly options: IBrowserSessionControllerOptions = {},
  ) {}

  open(slotId: string): IBrowserSessionBinding {
    let held = this.slots.get(slotId);
    if (!held) {
      held = new BrowserSessionController(
        new MemoryBrowserSessionSlotStorage(slotId, this.programStorage),
        this.runtimeOf,
        this.issuerOriginOf,
        this.options,
      );
      this.slots.set(slotId, held);
    }
    return held;
  }
}

/** Resolves a private browser session slot from an exact origin and opaque cookie. */
export class BrowserSessionLocator {
  static async open(store: IBrowserSessionStore, origin: string, cookie: string): Promise<IBrowserSessionBinding> {
    if (!IdentityRedirects.valid(origin) || new URL(origin).origin !== origin || !AuthHttpProtocol.isOpaqueToken(cookie)) {
      throw new IdentityError('INVALID_PASS');
    }
    const slotId = await IdentitySecrets.hash(JSON.stringify([new URL(origin).origin, cookie]));
    return store.open(slotId);
  }

  /** Revokes a browser session slot and returns its owner without triggering access refresh when supported. */
  static async revoke(
    binding: IBrowserSessionBinding,
    verifier?: { verify(token: string): Promise<{ readonly personId: string }> },
  ): Promise<IBrowserSessionRevokeResult> {
    if (binding.revokeWithOwner) {
      return IdentityReplies.value(await binding.revokeWithOwner());
    }
    let personId: string | null = null;
    if (verifier) {
      try {
        const access = await binding.access();
        if (access.ok) personId = (await verifier.verify(access.value)).personId;
      } catch {
        // safe: best-effort upstream revocation skips lookup when legacy binding is unreadable
      }
    }
    const revoked = IdentityReplies.value(await binding.revoke());
    return { revoked, personId };
  }
}
