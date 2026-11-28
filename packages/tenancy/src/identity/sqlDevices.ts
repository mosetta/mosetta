import { IdentityError } from '@mosetta/identity';
import type { IIdentityDevice, IIdentityDevices, TDevicePoll, TDeviceStatus } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';

interface IDeviceRow {
  hash: string; user_hash: string; state_hash: string; client_id: string; challenge: string; authorization_nonce: string;
  created_at: number; expires_at: number; interval_seconds: number; next_poll_at: number;
  status: TDeviceStatus; code: string | null; consumed_at: number | null; poll_result: TDevicePoll;
}

/** One primary SQL operation owns each poll outcome, across concurrent workers and restarts. */
export class SqlIdentityDevices implements IIdentityDevices {
  constructor(private readonly db: ISqlDatabase) {}

  private static device(row: IDeviceRow): IIdentityDevice {
    if (!['pending', 'approved', 'denied'].includes(row.status)
      || !Number.isSafeInteger(row.created_at) || !Number.isSafeInteger(row.expires_at) || row.expires_at <= row.created_at
      || !Number.isSafeInteger(row.interval_seconds) || row.interval_seconds < 5
      || row.status === 'approved' && (typeof row.code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(row.code))) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { hash: row.hash, userHash: row.user_hash, stateHash: row.state_hash, clientId: row.client_id,
      challenge: row.challenge, authorizationNonce: row.authorization_nonce, createdAt: row.created_at, expiresAt: row.expires_at,
      interval: row.interval_seconds, nextPollAt: row.next_poll_at, status: row.status, code: row.code, consumedAt: row.consumed_at };
  }

  async permitVerification(hash: string, now: number): Promise<boolean> {
    try {
      const row = await this.db.prepare('INSERT INTO identity_device_attempts (key_hash,started_at,hits) VALUES (?,?,1) '
        + 'ON CONFLICT(key_hash) DO UPDATE SET hits = CASE WHEN started_at <= ? THEN 1 ELSE hits + 1 END, '
        + 'started_at = CASE WHEN started_at <= ? THEN ? ELSE started_at END RETURNING hits')
        .bind(hash, now, now - 60, now - 60, now).first<{ hits: number }>();
      return !!row && row.hits <= 10;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async create(device: IIdentityDevice): Promise<void> {
    try {
      await this.db.batch([
        this.db.prepare('DELETE FROM identity_devices WHERE expires_at <= ?').bind(device.createdAt),
        this.db.prepare('DELETE FROM identity_device_attempts WHERE started_at <= ?').bind(device.createdAt - 3600),
        this.db.prepare('INSERT INTO identity_devices (hash,user_hash,state_hash,client_id,challenge,authorization_nonce,created_at,expires_at,interval_seconds,next_poll_at,status,code,consumed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .bind(device.hash, device.userHash, device.stateHash, device.clientId, device.challenge, device.authorizationNonce,
            device.createdAt, device.expiresAt, device.interval, device.nextPollAt, device.status, device.code, device.consumedAt),
      ]);
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  private async read(column: 'user_hash' | 'state_hash', hash: string, now: number): Promise<IIdentityDevice | null> {
    try {
      const row = await this.db.prepare(`SELECT * FROM identity_devices WHERE ${column} = ? AND expires_at > ?`).bind(hash, now).first<IDeviceRow>();
      return row ? SqlIdentityDevices.device(row) : null;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  byUser(hash: string, now: number): Promise<IIdentityDevice | null> {
    return this.read('user_hash', hash, now);
  }

  byState(hash: string, now: number): Promise<IIdentityDevice | null> {
    return this.read('state_hash', hash, now);
  }

  async complete(hash: string, code: string | null, now: number): Promise<boolean> {
    try {
      const result = await this.db.prepare('UPDATE identity_devices SET status = ?, code = ? WHERE state_hash = ? '
        + 'AND status = \'pending\' AND consumed_at IS NULL AND expires_at > ?').bind(code === null ? 'denied' : 'approved', code, hash, now).run();
      return result.meta.changes === 1;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async poll(
    ...args: [hash: string, clientId: string, challenge: string, now: number]
  ): Promise<{ readonly device: IIdentityDevice; readonly result: TDevicePoll } | null> {
    const [hash, clientId, challenge, now] = args;
    try {
      // SQL evaluates every right-hand side from the old row. The returned poll_result identifies
      // the exact outcome consumed by this operation, including two simultaneous token requests.
      const row = await this.db.prepare('UPDATE identity_devices SET '
        + 'poll_result = CASE WHEN next_poll_at > ? THEN \'slow_down\' ELSE status END, '
        + 'consumed_at = CASE WHEN next_poll_at <= ? AND status IN (\'approved\',\'denied\') THEN ? ELSE NULL END, '
        + 'next_poll_at = ? + interval_seconds + CASE WHEN next_poll_at > ? THEN 5 ELSE 0 END, '
        + 'interval_seconds = interval_seconds + CASE WHEN next_poll_at > ? THEN 5 ELSE 0 END '
        + 'WHERE hash = ? AND client_id = ? AND challenge = ? AND expires_at > ? AND consumed_at IS NULL RETURNING *')
        .bind(now, now, now, now, now, now, hash, clientId, challenge, now).first<IDeviceRow>();
      return row ? { device: SqlIdentityDevices.device(row), result: row.poll_result } : null;
    } catch {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
