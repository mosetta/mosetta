import type { DurableObjectState } from 'cloudflare:workers';
import type { IDevContentEnv, IDevContentPrincipal, IDevProjectReply } from './devContentTypes';
import { constantTimeEqual, isHex64, sha256Hex } from './devShared';
import { DevContentFailure } from './errors';

const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const PRINCIPAL_WINDOW_MS = 60_000;

export type TBootstrapResult = { readonly cookie: string; readonly expiresAtMs: number } | { readonly error: { readonly status: number; readonly code: string } };

/** Manages bootstrap keys, session hashes, and principal validation for `DevContentProject`. */
export class DevContentSessions {
  constructor(
    private readonly storage: DurableObjectState['storage'],
    private readonly env: IDevContentEnv,
  ) {}

  validate(principal: IDevContentPrincipal | null): void {
    const at = Date.now();
    if (!principal || principal.root !== this.env.DEV_CONTENT_ROOT || principal.expiresAtMs <= at) {
      throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
    }
    if (principal.session === 'initial-inventory' || principal.session === 'managed-read') return;
    const rows = this.storage.sql
      .exec('SELECT hash FROM dev_content_sessions WHERE hash = ? AND expires_at >= ? AND expires_at > ?', principal.session, principal.expiresAtMs, at)
      .toArray();
    if (!rows.length) throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
  }

  async bootstrap(key: string): Promise<TBootstrapResult> {
    const bootstrapExpires = Number(this.env.DEV_CONTENT_BOOTSTRAP_EXPIRES);
    if (!constantTimeEqual(key, this.env.DEV_CONTENT_BOOTSTRAP ?? '') || key.length < 64 || !Number.isSafeInteger(bootstrapExpires) || bootstrapExpires <= Date.now()) {
      return { error: { status: 403, code: 'LOCAL_WRITE_PRINCIPAL_REQUIRED' } };
    }
    const digest = await sha256Hex(key);
    if (this.storage.sql.exec('SELECT hash FROM dev_content_bootstrap WHERE hash = ?', digest).toArray().length) {
      return { error: { status: 403, code: 'LOCAL_BOOTSTRAP_USED' } };
    }
    const cookie = crypto.randomUUID() + crypto.randomUUID();
    const expiresAtMs = Date.now() + SESSION_TTL_MS;
    const sessionHash = await sha256Hex(cookie);
    this.storage.transactionSync(() => {
      this.storage.sql.exec('INSERT INTO dev_content_bootstrap(hash) VALUES (?)', digest);
      this.storage.sql.exec('INSERT INTO dev_content_sessions(hash,expires_at) VALUES (?,?)', sessionHash, expiresAtMs);
    });
    return { cookie, expiresAtMs };
  }

  async context(cookie: string | null, verifiedWrite: boolean): Promise<IDevContentPrincipal | null> {
    if (verifiedWrite) {
      const session = await sha256Hex(crypto.randomUUID());
      const expiresAtMs = Date.now() + PRINCIPAL_WINDOW_MS;
      this.storage.sql.exec('INSERT INTO dev_content_sessions(hash,expires_at) VALUES (?,?)', session, expiresAtMs);
      return { session, expiresAtMs, root: this.env.DEV_CONTENT_ROOT! };
    }
    if (!cookie) return null;
    const session = await sha256Hex(cookie);
    const row = this.storage.sql
      .exec<{ expires_at: number }>('SELECT expires_at FROM dev_content_sessions WHERE hash = ? AND expires_at > ?', session, Date.now())
      .toArray()[0];
    return row ? { session, expiresAtMs: Math.min(row.expires_at, Date.now() + PRINCIPAL_WINDOW_MS), root: this.env.DEV_CONTENT_ROOT! } : null;
  }

  revoke(principal: IDevContentPrincipal): IDevProjectReply {
    try {
      this.storage.transactionSync(() => {
        if (!isHex64(principal.session)) throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
        this.validate(principal);
        this.storage.sql.exec('DELETE FROM dev_content_sessions WHERE hash=?', principal.session);
      });
      return { status: 200, body: { ok: true } };
    } catch {
      // safe: invalid or already-revoked principals receive uniform 403 refusal
      return { status: 403, body: { error: { code: 'LOCAL_WRITE_PRINCIPAL_REQUIRED' } } };
    }
  }
}
