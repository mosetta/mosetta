import { RefreshWindow } from '../refreshWindow';
import { IdentityError } from '../errors/identityError';
import { IdentityClock } from '../clock';
import { IdentityValidation } from '../validation';
import { ProjectAccessRevisions } from './accessRevision';
import { ProjectAllowances } from './policy';
import type { IProjectAllowance } from './policy';
import type { IAccessProof } from '../access/model';
import type { ICurrentProjectAccess, ICurrentProjectAccessReader } from './currentModel';

/** Every layer keeps the source's deadline. Reading a hit never starts a new TTL. */
export class CurrentProjectAccessCache implements ICurrentProjectAccessReader {
  private readonly refreshes = new RefreshWindow();

  private readonly kept = new Map<string, ICurrentProjectAccess>();

  private readonly source: ICurrentProjectAccessReader | null;

  private readonly now: () => number;

  private readonly ttlMs: number;

  private readonly maxEntries: number;

  constructor(
    ...args: [
      source: ICurrentProjectAccessReader | null,
      now?: () => number,
      ttlMs?: number,
      maxEntries?: number,
    ]
  ) {
    const [source, now = Date.now, ttlMs = 10_000, maxEntries = 512] = args;
    this.source = source;
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    if (!IdentityValidation.isSafeIntInRange(ttlMs, 0) || !IdentityValidation.isSafeIntInRange(maxEntries, 1, 10_000)) {
      throw new IdentityError('INVALID_CONFIG');
    }
  }

  private static copy(value: ICurrentProjectAccess): ICurrentProjectAccess {
    return { cacheable: value.cacheable, personId: value.personId, sessionId: value.sessionId, tokenId: value.tokenId, audience: value.audience,
      kind: value.kind, ...(value.grantId ? { grantId: value.grantId } : {}), projectId: value.projectId, accessRevision: value.accessRevision,
      scopeIds: [...value.scopeIds], may: value.may.map((one) => ({ ...one })), checkedAtMs: value.checkedAtMs, expiresAtMs: value.expiresAtMs };
  }

  private static matchesIdentity(value: ICurrentProjectAccess, proof: IAccessProof, projectId: string): boolean {
    return IdentityValidation.isPlainObject(value)
      && value.personId === proof.personId && value.sessionId === proof.sessionId && value.tokenId === proof.tokenId
      && value.kind === proof.kind && value.grantId === proof.grantId && value.audience === proof.audience
      && value.projectId === projectId && typeof value.cacheable === 'boolean';
  }

  private static hasValidAllowances(value: ICurrentProjectAccess, projectId: string): boolean {
    if (!Array.isArray(value.scopeIds) || !value.scopeIds.every(ProjectAllowances.isId)) return false;
    if (new Set(value.scopeIds).size !== value.scopeIds.length || !Array.isArray(value.may)) return false;
    if (ProjectAllowances.of({ may: value.may }).length !== value.may.length) return false;
    return !value.may.some((one: IProjectAllowance) => one.projectId !== projectId || (one.scopeId !== '*' && !value.scopeIds.includes(one.scopeId)));
  }

  private async loadFromSource(
    input: { readonly proof: IAccessProof; readonly projectId: string; readonly source: ICurrentProjectAccessReader; readonly fresh: boolean },
  ): Promise<ICurrentProjectAccess> {
    let value = await input.source.read(input.proof, input.projectId, { fresh: input.fresh });
    if (!IdentityValidation.isPlainObject(value)) throw new IdentityError('IDENTITY_UNAVAILABLE');
    ProjectAccessRevisions.require(value.accessRevision);
    if (!input.fresh && value.cacheable && Math.min(value.expiresAtMs, value.checkedAtMs + this.ttlMs) <= this.now()) {
      // A shorter local TTL also bypasses an older upstream cache, rather than restarting it.
      value = await input.source.read(input.proof, input.projectId, { fresh: true });
    }
    if (!CurrentProjectAccessCache.matchesIdentity(value, input.proof, input.projectId)
      || !CurrentProjectAccessCache.hasValidAllowances(value, input.projectId)) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    ProjectAccessRevisions.require(value.accessRevision);
    return value;
  }

  async read(proof: IAccessProof, projectId: string, options: { readonly fresh?: boolean } = {}): Promise<ICurrentProjectAccess> {
    if (!this.source) throw new IdentityError('INVALID_CONFIG');
    return this.readUsing(proof, projectId, this.source, options);
  }

  /** Keeps data across requests while each load uses only the current request's transport. */
  async readUsing(
    ...args: [
      proof: IAccessProof,
      projectId: string,
      source: ICurrentProjectAccessReader,
      options?: { readonly fresh?: boolean },
    ]
  ): Promise<ICurrentProjectAccess> {
    const [proof, projectId, source, options = {}] = args;
    let now = this.now();
    if (proof.expiresAt * 1000 <= now) throw new IdentityError('INVALID_PASS');
    const key = JSON.stringify([proof, projectId]);
    const fresh = options.fresh === true || this.ttlMs === 0;
    const wait = !fresh && this.refreshes.wait(key);
    if (wait) {
      await wait;
      now = this.now();
      if (proof.expiresAt * 1000 <= now) throw new IdentityError('INVALID_PASS');
    }
    const kept = this.kept.get(key);
    if (!fresh && kept && kept.checkedAtMs <= now && kept.expiresAtMs > now) return CurrentProjectAccessCache.copy(kept);
    this.kept.delete(key);
    return this.refreshes.load(key, fresh, async publishable => {
      const value = await this.loadFromSource({ proof, projectId, source, fresh });
      const checked = this.now();
      const stamp = IdentityClock.normalizeRemoteStamp({ checkedAtMs: value.checkedAtMs, expiresAtMs: value.expiresAtMs, now: checked });
      if (proof.expiresAt * 1000 <= checked) throw new IdentityError('INVALID_PASS');
      const result = CurrentProjectAccessCache.copy({ ...value, cacheable: value.cacheable && this.ttlMs > 0,
        checkedAtMs: stamp.checkedAtMs,
        expiresAtMs: Math.min(stamp.expiresAtMs, stamp.checkedAtMs + this.ttlMs, proof.expiresAt * 1000) });
      if (result.cacheable && result.expiresAtMs <= checked) throw new IdentityError('IDENTITY_UNAVAILABLE');
      if (result.cacheable && publishable()) {
        IdentityValidation.evictOldestIfFull(this.kept, this.maxEntries);
        this.kept.set(key, CurrentProjectAccessCache.copy(result));
      }
      return result;
    });
  }
}
