// Session bootstrap, validation, and revocation helpers backed by `ISqlStorage` for `DevContentProject`.
import type { IDevContentEnv, IDevContentPrincipal } from './devContentProject';
import { constantTimeEqual, sha256Hex } from './devUtils';
import { DevContentFailure } from './errors';
import type { ISqlStorage } from './nodeSqlStorage';

export function validateContentPrincipal(
  storage: ISqlStorage,
  root: string | undefined,
  principal: IDevContentPrincipal | null,
): void {
  const at = Date.now();
  if (!principal || principal.root !== root || principal.expiresAtMs <= at) {
    throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
  }
  if (
    !['initial-inventory', 'managed-read'].includes(principal.session)
    && !storage.sql
      .exec('SELECT hash FROM dev_content_sessions WHERE hash = ? AND expires_at >= ? AND expires_at > ?', principal.session, principal.expiresAtMs, at)
      .toArray().length
  ) {
    throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
  }
}

export async function bootstrapDevSession(
  storage: ISqlStorage,
  env: IDevContentEnv,
  key: string,
): Promise<{ cookie: string; expiresAtMs: number } | { error: { status: number; code: string } }> {
  const bootstrapExpires = Number(env.DEV_CONTENT_BOOTSTRAP_EXPIRES);
  if (!constantTimeEqual(key, env.DEV_CONTENT_BOOTSTRAP ?? '') || key.length < 64 || !Number.isSafeInteger(bootstrapExpires) || bootstrapExpires <= Date.now()) {
    return { error: { status: 403, code: 'LOCAL_WRITE_PRINCIPAL_REQUIRED' } };
  }
  const digest = await sha256Hex(key);
  if (storage.sql.exec('SELECT hash FROM dev_content_bootstrap WHERE hash = ?', digest).toArray().length) {
    return { error: { status: 403, code: 'LOCAL_BOOTSTRAP_USED' } };
  }
  const cookie = crypto.randomUUID() + crypto.randomUUID();
  const expiresAtMs = Date.now() + 8 * 60 * 60 * 1000;
  const sessionHash = await sha256Hex(cookie);
  storage.transaction(() => {
    storage.sql.exec('INSERT INTO dev_content_bootstrap(hash) VALUES (?)', digest);
    storage.sql.exec('INSERT INTO dev_content_sessions(hash,expires_at) VALUES (?,?)', sessionHash, expiresAtMs);
  });
  return { cookie, expiresAtMs };
}

export async function resolveDevSessionContext(
  storage: ISqlStorage,
  root: string,
  options: { readonly cookie: string | null; readonly verifiedWrite: boolean },
): Promise<IDevContentPrincipal | null> {
  if (options.verifiedWrite) {
    const session = await sha256Hex(crypto.randomUUID());
    const expiresAtMs = Date.now() + 60_000;
    storage.sql.exec('INSERT INTO dev_content_sessions(hash,expires_at) VALUES (?,?)', session, expiresAtMs);
    return { session, expiresAtMs, root };
  }
  if (!options.cookie) return null;
  const session = await sha256Hex(options.cookie);
  const row = storage.sql
    .exec<{ expires_at: number }>('SELECT expires_at FROM dev_content_sessions WHERE hash = ? AND expires_at > ?', session, Date.now())
    .toArray()[0];
  return row ? { session, expiresAtMs: Math.min(row.expires_at, Date.now() + 60_000), root } : null;
}

export function revokeDevSession(
  storage: ISqlStorage,
  root: string | undefined,
  principal: IDevContentPrincipal,
): { status: number; body: unknown } {
  try {
    storage.transaction(() => {
      if (!/^[a-f0-9]{64}$/.test(principal.session)) {
        throw new DevContentFailure(403, 'LOCAL_WRITE_PRINCIPAL_REQUIRED');
      }
      validateContentPrincipal(storage, root, principal);
      storage.sql.exec('DELETE FROM dev_content_sessions WHERE hash=?', principal.session);
    });
    return { status: 200, body: { ok: true } };
  } catch {
    // fallback: invalid/expired principal returns 403 LOCAL_WRITE_PRINCIPAL_REQUIRED.
    return { status: 403, body: { error: { code: 'LOCAL_WRITE_PRINCIPAL_REQUIRED' } } };
  }
}
