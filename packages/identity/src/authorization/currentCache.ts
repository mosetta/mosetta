import { IdentityError } from '../errors/identityError';
import { ProjectAllowances } from './policy';
import type { IProjectAllowance } from './policy';
import type { IAccessProof } from '../access/model';
import type { ICurrentProjectAccess, ICurrentProjectAccessReader } from './currentModel';

/** Every layer keeps the source's deadline. Reading a hit never starts a new TTL. */
export class CurrentProjectAccessCache implements ICurrentProjectAccessReader {
  private readonly kept = new Map<string, ICurrentProjectAccess>();

  constructor(
    private readonly source: ICurrentProjectAccessReader,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 10_000,
    private readonly maxEntries = 512,
  ) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 0 || !Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 10_000) throw new IdentityError('INVALID_CONFIG');
  }

  private static copy(value: ICurrentProjectAccess): ICurrentProjectAccess {
    return { ...value, scopeIds: [...value.scopeIds], may: value.may.map((one) => ({ ...one })) };
  }

  async read(proof: IAccessProof, projectId: string, options: { readonly fresh?: boolean } = {}): Promise<ICurrentProjectAccess> {
    const now = this.now();
    if (proof.expiresAt * 1000 <= now) throw new IdentityError('INVALID_PASS');
    const key = JSON.stringify([proof, projectId]);
    const fresh = options.fresh === true || this.ttlMs === 0;
    const kept = this.kept.get(key);
    if (!fresh && kept && kept.checkedAtMs <= now && kept.expiresAtMs > now) return CurrentProjectAccessCache.copy(kept);
    this.kept.delete(key);
    let value = await this.source.read(proof, projectId, { fresh });
    if (!fresh && value.cacheable && Math.min(value.expiresAtMs, value.checkedAtMs + this.ttlMs) <= this.now()) {
      // A shorter local TTL also bypasses an older upstream cache, rather than restarting it.
      value = await this.source.read(proof, projectId, { fresh: true });
    }
    if (value.personId !== proof.personId || value.sessionId !== proof.sessionId || value.tokenId !== proof.tokenId
      || value.kind !== proof.kind || value.grantId !== proof.grantId || value.audience !== proof.audience || value.projectId !== projectId
      || typeof value.cacheable !== 'boolean' || !Number.isSafeInteger(value.checkedAtMs) || value.checkedAtMs > this.now()
      || !Number.isSafeInteger(value.expiresAtMs) || value.expiresAtMs < value.checkedAtMs
      || !Array.isArray(value.scopeIds) || !value.scopeIds.every(ProjectAllowances.isId)
      || new Set(value.scopeIds).size !== value.scopeIds.length || !Array.isArray(value.may)
      || ProjectAllowances.of({ may: value.may }).length !== value.may.length
      || value.may.some((one: IProjectAllowance) => one.projectId !== projectId || one.scopeId !== '*' && !value.scopeIds.includes(one.scopeId))) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (proof.expiresAt * 1000 <= this.now()) throw new IdentityError('INVALID_PASS');
    const result = CurrentProjectAccessCache.copy({ ...value, cacheable: value.cacheable && this.ttlMs > 0,
      expiresAtMs: Math.min(value.expiresAtMs, value.checkedAtMs + this.ttlMs, proof.expiresAt * 1000) });
    if (result.cacheable && result.expiresAtMs <= this.now()) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (result.cacheable) {
      if (this.kept.size >= this.maxEntries) this.kept.delete(this.kept.keys().next().value!);
      this.kept.set(key, CurrentProjectAccessCache.copy(result));
    }
    return result;
  }
}
