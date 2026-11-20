import { IdentityError } from '../errors/identityError';
import { normalizeRemoteStamp } from '../clock';
import { ProjectAccessRevisions } from './accessRevision';
import { ProjectAllowances } from './policy';
import type { IProjectAllowance } from './policy';
import type { IAccessProof } from '../access/model';
import type { ICurrentProjectAccess, ICurrentProjectAccessReader } from './currentModel';

/** Every layer keeps the source's deadline. Reading a hit never starts a new TTL. */
export class CurrentProjectAccessCache implements ICurrentProjectAccessReader {
  private readonly kept = new Map<string, ICurrentProjectAccess>();

  constructor(
    private readonly source: ICurrentProjectAccessReader | null,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 10_000,
    private readonly maxEntries = 512,
  ) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 0 || !Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 10_000) throw new IdentityError('INVALID_CONFIG');
  }

  private static copy(value: ICurrentProjectAccess): ICurrentProjectAccess {
    return { cacheable: value.cacheable, personId: value.personId, sessionId: value.sessionId, tokenId: value.tokenId, audience: value.audience,
      kind: value.kind, ...(value.grantId ? { grantId: value.grantId } : {}), projectId: value.projectId, accessRevision: value.accessRevision,
      scopeIds: [...value.scopeIds], may: value.may.map((one) => ({ ...one })), checkedAtMs: value.checkedAtMs, expiresAtMs: value.expiresAtMs };
  }

  async read(proof: IAccessProof, projectId: string, options: { readonly fresh?: boolean } = {}): Promise<ICurrentProjectAccess> {
    if (!this.source) throw new IdentityError('INVALID_CONFIG');
    return this.readUsing(proof, projectId, this.source, options);
  }

  /** Keeps data across requests while each load uses only the current request's transport. */
  async readUsing(proof: IAccessProof, projectId: string, source: ICurrentProjectAccessReader, options: { readonly fresh?: boolean } = {}): Promise<ICurrentProjectAccess> {
    const now = this.now();
    if (proof.expiresAt * 1000 <= now) throw new IdentityError('INVALID_PASS');
    const key = JSON.stringify([proof, projectId]);
    const fresh = options.fresh === true || this.ttlMs === 0;
    const kept = this.kept.get(key);
    if (!fresh && kept && kept.checkedAtMs <= now && kept.expiresAtMs > now) return CurrentProjectAccessCache.copy(kept);
    this.kept.delete(key);
    let value = await source.read(proof, projectId, { fresh });
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    ProjectAccessRevisions.require(value.accessRevision);
    if (!fresh && value.cacheable && Math.min(value.expiresAtMs, value.checkedAtMs + this.ttlMs) <= this.now()) {
      // A shorter local TTL also bypasses an older upstream cache, rather than restarting it.
      value = await source.read(proof, projectId, { fresh: true });
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || value.personId !== proof.personId || value.sessionId !== proof.sessionId || value.tokenId !== proof.tokenId
      || value.kind !== proof.kind || value.grantId !== proof.grantId || value.audience !== proof.audience || value.projectId !== projectId
      || typeof value.cacheable !== 'boolean'
      || !Array.isArray(value.scopeIds) || !value.scopeIds.every(ProjectAllowances.isId)
      || new Set(value.scopeIds).size !== value.scopeIds.length || !Array.isArray(value.may)
      || ProjectAllowances.of({ may: value.may }).length !== value.may.length
      || value.may.some((one: IProjectAllowance) => one.projectId !== projectId || one.scopeId !== '*' && !value.scopeIds.includes(one.scopeId))) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const checked = this.now();
    const stamp = normalizeRemoteStamp(value.checkedAtMs, value.expiresAtMs, checked);
    ProjectAccessRevisions.require(value.accessRevision);
    if (proof.expiresAt * 1000 <= checked) throw new IdentityError('INVALID_PASS');
    const result = CurrentProjectAccessCache.copy({ ...value, cacheable: value.cacheable && this.ttlMs > 0,
      checkedAtMs: stamp.checkedAtMs,
      expiresAtMs: Math.min(stamp.expiresAtMs, stamp.checkedAtMs + this.ttlMs, proof.expiresAt * 1000) });
    if (result.cacheable && result.expiresAtMs <= checked) throw new IdentityError('IDENTITY_UNAVAILABLE');
    if (result.cacheable) {
      if (this.kept.size >= this.maxEntries) this.kept.delete(this.kept.keys().next().value!);
      this.kept.set(key, CurrentProjectAccessCache.copy(result));
    }
    return result;
  }
}
