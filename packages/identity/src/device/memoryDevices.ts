import { IdentityError } from '../errors/identityError';
import type { IIdentityDevice, IIdentityDevices, TDevicePoll } from './model';

/** Deterministic temporary adapter; production uses an atomic durable store. */
export class MemoryIdentityDevices implements IIdentityDevices {
  private readonly records = new Map<string, IIdentityDevice>();

  private readonly attempts = new Map<string, { started: number; hits: number }>();

  permitVerification(hash: string, now: number): Promise<boolean> {
    const old = this.attempts.get(hash);
    const count = old && old.started > now - 60 ? { started: old.started, hits: old.hits + 1 } : { started: now, hits: 1 };
    this.attempts.set(hash, count);
    return Promise.resolve(count.hits <= 10);
  }

  create(device: IIdentityDevice): Promise<void> {
    for (const [hash, held] of this.records) if (held.expiresAt <= device.createdAt) this.records.delete(hash);
    if ([...this.records.values()].some((one) => one.hash === device.hash || one.userHash === device.userHash || one.stateHash === device.stateHash)) {
      return Promise.reject(new IdentityError('IDENTITY_UNAVAILABLE'));
    }
    this.records.set(device.hash, structuredClone(device));
    return Promise.resolve();
  }

  byState(hash: string, now: number): Promise<IIdentityDevice | null> {
    const device = [...this.records.values()].find((one) => one.stateHash === hash && one.expiresAt > now);
    return Promise.resolve(device ? structuredClone(device) : null);
  }

  byUser(hash: string, now: number): Promise<IIdentityDevice | null> {
    const device = [...this.records.values()].find((one) => one.userHash === hash && one.expiresAt > now);
    return Promise.resolve(device ? structuredClone(device) : null);
  }

  complete(hash: string, code: string | null, now: number): Promise<boolean> {
    const device = [...this.records.values()].find((one) => one.stateHash === hash && one.expiresAt > now && one.status === 'pending' && one.consumedAt === null);
    if (!device) return Promise.resolve(false);
    this.records.set(device.hash, { ...device, code, status: code ? 'approved' : 'denied' });
    return Promise.resolve(true);
  }

  poll(
    ...args: [hash: string, clientId: string, challenge: string, now: number]
  ): Promise<{ device: IIdentityDevice; result: TDevicePoll } | null> {
    const [hash, clientId, challenge, now] = args;
    const device = this.records.get(hash);
    if (!device || device.clientId !== clientId || device.challenge !== challenge || device.expiresAt <= now || device.consumedAt !== null) return Promise.resolve(null);
    const result: TDevicePoll = device.nextPollAt > now ? 'slow_down' : device.status;
    const interval = device.interval + (result === 'slow_down' ? 5 : 0);
    const updated = { ...device, interval, nextPollAt: now + interval,
      consumedAt: result === 'approved' || result === 'denied' ? now : null };
    this.records.set(hash, updated);
    return Promise.resolve({ device: structuredClone(updated), result });
  }
}
