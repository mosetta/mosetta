import { AccessPassPolicy, IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { AccessPolicy } from '@mosetta/identity/authorization';
import type { AccessPassVerifier, CurrentIdentity, CurrentProjectAccess, IAccessProof, IProjectMutationAccess } from '@mosetta/identity';
import type { IResourceAuthorityCheck, IResourceOwnership } from '@mosetta/tenancy';

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export interface IResourceReadLease {
  /** Fresh current/family and primary ownership confirmation; never a module-supplied boolean. */
  confirm(): Promise<void>;
  /** Synchronous original/fresh deadline check after the final await and before physical fetch. */
  checkpoint(): void;
}

export interface IResourceStorePrimary {
  lookup(projectId: string, kind: string, lookupKey: string): Promise<IResourceOwnership | null>;
  list(projectId: string, kind: string): Promise<readonly IResourceOwnership[]>;
  confirm(ownership: IResourceOwnership, check: IResourceAuthorityCheck): Promise<boolean>;
  confirmBatch?(ownerships: readonly IResourceOwnership[], check: IResourceAuthorityCheck): Promise<ReadonlySet<string>>;
}

export async function available<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  }
}

/** Reads a response body into a bounded byte buffer (<= 16 MiB) before crossing a trust boundary. */
export async function readBoundedResponseBody(response: Response): Promise<{ readonly bytes: Uint8Array<ArrayBuffer> | null; readonly size: number }> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: null, size: 0 };
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    size += next.value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(new ArrayBuffer(size));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, size };
}

interface IFixedCredentialStoreReadState {
  readonly projectId: string;
  readonly token: string;
  readonly verifier: AccessPassVerifier;
  readonly current: Pick<CurrentProjectAccess, 'readForMutation'>;
  readonly primary: IResourceStorePrimary;
  readonly proof: IAccessProof;
  readonly original: IProjectMutationAccess;
  readonly family: Pick<CurrentIdentity, 'read'>;
}

const isValidLiveOwnership = (held: IResourceOwnership, projectId: string): boolean => (
  held.projectId === projectId
  && held.state === 'live'
  && held.scopeId !== null
  && AccessPassPolicy.text(held.resourceId, 512)
  && AccessPassPolicy.text(held.incarnation, 512)
  && Number.isSafeInteger(held.accessVersion)
  && held.accessVersion >= 1
);

/** Construct in Root with the original selected bearer, never from request/body identity JSON. */
export class FixedCredentialStoreReadAuthority {
  readonly projectId: string;

  readonly #token: string;

  readonly #state: Omit<IFixedCredentialStoreReadState, 'projectId' | 'token'>;

  private constructor(state: IFixedCredentialStoreReadState) {
    this.projectId = state.projectId;
    this.#token = state.token;
    this.#state = {
      verifier: state.verifier,
      current: state.current,
      primary: state.primary,
      proof: state.proof,
      original: state.original,
      family: state.family,
    };
  }

  /** Eager invocation binding fixes the original bounded window before any module storage call. */
  static async bind(
    ...args: [
      projectId: string,
      token: string,
      verifier: AccessPassVerifier,
      current: Pick<CurrentProjectAccess, 'readForMutation'>,
      primary: IResourceStorePrimary,
      family: Pick<CurrentIdentity, 'read'>,
    ]
  ): Promise<FixedCredentialStoreReadAuthority> {
    const [projectId, token, verifier, current, primary, family] = args;
    const proof = await available(() => verifier.verify(token));
    const original = await available(() => current.readForMutation(proof, projectId));
    const authority = new FixedCredentialStoreReadAuthority({ projectId, token, verifier, current, primary, proof, original, family });
    authority.checkpoint();
    return authority;
  }

  /** Restore a Root-created window; every operation repeats fresh family and primary SQL fences. */
  static async resume(
    ...args: [
      projectId: string,
      token: string,
      verifier: AccessPassVerifier,
      current: Pick<CurrentProjectAccess, 'readForMutation'>,
      primary: IResourceStorePrimary,
      original: IProjectMutationAccess,
      family: Pick<CurrentIdentity, 'read'>,
    ]
  ): Promise<FixedCredentialStoreReadAuthority> {
    const [projectId, token, verifier, current, primary, original, family] = args;
    const proof = await available(() => verifier.verify(token));
    if (original.current.projectId !== projectId || original.current.personId !== proof.personId
      || original.current.sessionId !== proof.sessionId || original.current.tokenId !== proof.tokenId
      || original.current.kind !== proof.kind) throw new IdentityError('INVALID_PASS');
    const held = new FixedCredentialStoreReadAuthority({ projectId, token, verifier, current, primary, proof, original, family });
    held.checkpoint();
    return held;
  }

  checkpoint(): void {
    const now = Date.now();
    if (this.#state.proof.expiresAt * 1000 <= now) throw new IdentityError('INVALID_PASS');
    if (this.#state.original.sourceExpiresAtMs <= now
      || (this.#state.original.current.cacheable && this.#state.original.current.expiresAtMs <= now)) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async #confirmPrimary(held: IResourceOwnership, proof: IAccessProof, check: IResourceAuthorityCheck): Promise<boolean> {
    if (!this.#state.original.current.cacheable) return this.#state.primary.confirm(held, check);
    const [family, primary] = await Promise.allSettled([this.#state.family.read(proof), this.#state.primary.confirm(held, check)]);
    if (family.status === 'rejected') throw family.reason;
    if (primary.status === 'rejected') throw primary.reason;
    return primary.value;
  }

  async #runPrimaryBatch(candidates: readonly IResourceOwnership[], check: IResourceAuthorityCheck): Promise<ReadonlySet<string>> {
    if (this.#state.primary.confirmBatch) return this.#state.primary.confirmBatch(candidates, check);
    const settled = await Promise.allSettled(candidates.map((held) => this.#state.primary.confirm(held, check)));
    const confirmed = new Set<string>();
    for (let i = 0; i < settled.length; i += 1) {
      const outcome = settled[i];
      if (outcome.status === 'rejected') throw outcome.reason;
      if (outcome.value) confirmed.add(candidates[i].resourceId);
    }
    return confirmed;
  }

  async #confirmPrimaryBatch(candidates: readonly IResourceOwnership[], proof: IAccessProof, check: IResourceAuthorityCheck): Promise<ReadonlySet<string>> {
    if (!this.#state.original.current.cacheable) return this.#runPrimaryBatch(candidates, check);
    const [family, primary] = await Promise.allSettled([this.#state.family.read(proof), this.#runPrimaryBatch(candidates, check)]);
    if (family.status === 'rejected') throw family.reason;
    if (primary.status === 'rejected') throw primary.reason;
    return primary.value;
  }

  #checkAuthorityDeadline(check: IResourceAuthorityCheck): void {
    this.checkpoint();
    if (check.sourceDeadlineMs <= Date.now() || (check.cacheable && check.decisionDeadlineMs <= Date.now())) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  /** O(1)-SQL batch authorization for list reads under the exact same trust boundary as single read(). */
  async confirmReadableBatch(ownerships: readonly IResourceOwnership[]): Promise<ReadonlySet<string>> {
    if (ownerships.length === 0) {
      this.checkpoint();
      return new Set();
    }
    try {
      this.checkpoint();
      const proof = await this.#state.verifier.verify(this.#token);
      this.checkpoint();
      if (JSON.stringify(proof) !== JSON.stringify(this.#state.proof)) throw new IdentityError('INVALID_PASS');
      const result = this.#state.original.current.cacheable
        ? this.#state.original
        : await this.#state.current.readForMutation(proof, this.projectId);
      this.checkpoint();
      const catalogueMatches = JSON.stringify(result.catalogue) === JSON.stringify(this.#state.original.catalogue);
      const policy = new AccessPolicy(this.projectId, result.current.scopeIds);
      // The ceiling is fixed only for this synchronous pass. Every candidate
      // still needs its own live ownership tuple checked by the primary.
      const scopes = new Map<string, boolean>();
      const candidates = catalogueMatches ? ownerships.filter((held) => {
        if (!isValidLiveOwnership(held, this.projectId)) return false;
        const scope = held.scopeId!;
        let allowed = scopes.get(scope);
        if (allowed === undefined) {
          allowed = policy.can(result.current, 'content.read', scope);
          scopes.set(scope, allowed);
        }
        return allowed;
      }) : [];
      if (candidates.length === 0) {
        if (this.#state.original.current.cacheable) {
          await this.#state.family.read(proof);
          this.checkpoint();
        }
        return new Set();
      }
      const check: IResourceAuthorityCheck = {
        proof,
        catalogue: result.catalogue,
        accessRevision: result.current.accessRevision,
        checkedAtMs: result.current.checkedAtMs,
        cacheable: result.current.cacheable,
        decisionDeadlineMs: result.current.expiresAtMs,
        sourceDeadlineMs: Math.min(result.sourceExpiresAtMs, this.#state.original.sourceExpiresAtMs),
        ceilingDigest: await ProjectCataloguePolicy.hash(JSON.stringify(result.current.may)),
      };
      this.#checkAuthorityDeadline(check);
      const allowed = await this.#confirmPrimaryBatch(candidates, proof, check);
      this.#checkAuthorityDeadline(check);
      return allowed;
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async read(ownership: IResourceOwnership): Promise<IResourceReadLease> {
    const held = Object.freeze({ ...ownership });
    let latest: IResourceAuthorityCheck | null = null;
    const checkpoint = (): void => {
      this.checkpoint();
      if (latest && (latest.sourceDeadlineMs <= Date.now() || (latest.cacheable && latest.decisionDeadlineMs <= Date.now()))) {
        throw new IdentityError('IDENTITY_UNAVAILABLE');
      }
    };
    const confirm = async (): Promise<void> => {
      try {
        checkpoint();
        const proof = await this.#state.verifier.verify(this.#token);
        checkpoint();
        if (JSON.stringify(proof) !== JSON.stringify(this.#state.proof)) throw new IdentityError('INVALID_PASS');
        if (!isValidLiveOwnership(held, this.projectId)) throw new IdentityError('FORBIDDEN');
        const result = this.#state.original.current.cacheable
          ? this.#state.original
          : await this.#state.current.readForMutation(proof, this.projectId);
        checkpoint();
        if (JSON.stringify(result.catalogue) !== JSON.stringify(this.#state.original.catalogue)
          || !new AccessPolicy(this.projectId, result.current.scopeIds).can(result.current, 'content.read', held.scopeId!)) {
          if (this.#state.original.current.cacheable) {
            await this.#state.family.read(proof);
            checkpoint();
          }
          throw new IdentityError('FORBIDDEN');
        }
        latest = {
          proof,
          catalogue: result.catalogue,
          accessRevision: result.current.accessRevision,
          checkedAtMs: result.current.checkedAtMs,
          cacheable: result.current.cacheable,
          decisionDeadlineMs: result.current.expiresAtMs,
          sourceDeadlineMs: Math.min(result.sourceExpiresAtMs, this.#state.original.sourceExpiresAtMs),
          ceilingDigest: await ProjectCataloguePolicy.hash(JSON.stringify(result.current.may)),
        };
        checkpoint();
        const allowed = await this.#confirmPrimary(held, proof, latest);
        checkpoint();
        if (!allowed) throw new IdentityError('FORBIDDEN');
      } catch (error) {
        throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      }
    };
    await confirm();
    return { confirm, checkpoint };
  }
}
