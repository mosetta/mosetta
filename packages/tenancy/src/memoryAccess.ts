// Access from a program, in memory — for unit tests and anything without a database.
// Single-threaded JS makes every operation atomic by construction.
import { normalizeUser, userKey } from './model';
import type { IUserRef } from './model';
import type { IAccessRegistry, IAccessToken, ICreateSignInInput, ICreateTokenInput, ISignInRequest, TSignInTake } from './access';
import type { IRegistryClock } from './memory';

export class MemoryAccess implements IAccessRegistry {
  /** id → token and its hash */
  private readonly tokens = new Map<string, { token: IAccessToken; hash: string }>();

  /** user code → request and its poll hash */
  private readonly requests = new Map<string, { request: ISignInRequest; pollHash: string }>();

  private readonly now: () => string;

  private readonly newId: () => string;

  constructor({ now = () => new Date().toISOString(), newId = () => crypto.randomUUID() }: IRegistryClock = {}) {
    this.now = now;
    this.newId = newId;
  }

  createToken(input: ICreateTokenInput): Promise<IAccessToken> {
    const token: IAccessToken = {
      id: this.newId(),
      user: normalizeUser(input.user),
      label: input.label,
      createdAt: this.now(),
      expiresAt: input.expiresAt,
      lastUsedAt: null,
      ...(input.scope ? { scope: input.scope } : {}),
    };
    this.tokens.set(token.id, { token, hash: input.hash });
    return Promise.resolve(token);
  }

  tokensOf(user: IUserRef): Promise<IAccessToken[]> {
    const key = userKey(user);
    return Promise.resolve([...this.tokens.values()].map((t) => t.token)
      .filter((t) => userKey(t.user) === key)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }

  tokenByHash(hash: string): Promise<IAccessToken | null> {
    return Promise.resolve([...this.tokens.values()].find((t) => t.hash === hash)?.token ?? null);
  }

  touchToken(id: string, at: string): Promise<void> {
    const held = this.tokens.get(id);
    if (held) this.tokens.set(id, { ...held, token: { ...held.token, lastUsedAt: at } });
    return Promise.resolve();
  }

  revokeToken(user: IUserRef, id: string): Promise<boolean> {
    const held = this.tokens.get(id);
    if (!held || userKey(held.token.user) !== userKey(user)) return Promise.resolve(false);
    this.tokens.delete(id);
    return Promise.resolve(true);
  }

  createSignInRequest(input: ICreateSignInInput): Promise<boolean> {
    if (this.requests.has(input.userCode)) return Promise.resolve(false);
    const request: ISignInRequest = { userCode: input.userCode, label: input.label, createdAt: this.now(), expiresAt: input.expiresAt, approvedBy: null };
    this.requests.set(input.userCode, { request, pollHash: input.pollHash });
    return Promise.resolve(true);
  }

  signInRequest(userCode: string, now: string): Promise<ISignInRequest | null> {
    const held = this.requests.get(userCode);
    return Promise.resolve(held && held.request.expiresAt > now ? held.request : null);
  }

  approveSignInRequest(userCode: string, user: IUserRef, now: string): Promise<boolean> {
    const held = this.requests.get(userCode);
    if (!held || held.request.expiresAt <= now || held.request.approvedBy) return Promise.resolve(false);
    this.requests.set(userCode, { ...held, request: { ...held.request, approvedBy: normalizeUser(user) } });
    return Promise.resolve(true);
  }

  takeSignInRequest(pollHash: string, now: string): Promise<TSignInTake> {
    const held = [...this.requests.values()].find((r) => r.pollHash === pollHash);
    if (!held) return Promise.resolve({ status: 'unknown' });
    if (held.request.expiresAt <= now) {
      this.requests.delete(held.request.userCode);
      return Promise.resolve({ status: 'unknown' });
    }
    if (!held.request.approvedBy) return Promise.resolve({ status: 'pending' });
    this.requests.delete(held.request.userCode);
    return Promise.resolve({ status: 'approved', user: held.request.approvedBy, label: held.request.label });
  }
}
