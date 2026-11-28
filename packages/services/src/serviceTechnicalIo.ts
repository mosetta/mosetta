import { verifyToken } from '@mosetta/host-platform/tokens';
import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { PROJECT_IO_SQL_NOW, SqlServiceTechnical } from '@mosetta/tenancy';
import type { IProjectIoLease, IServiceTechnicalAttempt, IServiceTechnicalProject, ISqlDatabase } from '@mosetta/tenancy';
import type { IInstallation } from './protocol';
import { GuardedServiceInstallations } from './serviceInstallationsIo';

export interface IServiceTechnicalIntent {
  readonly consumer: string;
  readonly publisher: string;
  readonly brand: string;
  readonly version: string;
  readonly grant: readonly string[];
  readonly proof: string;
  readonly expiresAtMs: number;
}

export interface IServiceTechnicalOutgoing {
  finish(): Promise<void>;
  uncertain(): Promise<void>;
}

export interface IServiceTechnicalIncoming {
  create(installation: IInstallation): Promise<void>;
  refuse(): Promise<void>;
  uncertain(): Promise<void>;
}

export interface IServiceTechnicalPort {
  outgoing(input: Omit<IServiceTechnicalIntent, 'expiresAtMs'>): Promise<IServiceTechnicalOutgoing>;
  incoming(input: IServiceTechnicalIntent): Promise<IServiceTechnicalIncoming>;
  remove(installation: IInstallation): Promise<void>;
}

export interface IServiceTechnicalConfig {
  readonly primary: ISqlDatabase;
  readonly internal: ISqlDatabase;
  readonly origin: string;
  readonly projectId: string;
  readonly secret: string | null;
  /** Actual local primary records only. A foreign literal origin returns null. */
  project(origin: string): Promise<IServiceTechnicalProject | null>;
  readonly now?: () => number;
}

export const SERVICE_TECHNICAL_INTERNAL_MIGRATIONS = [{
  name: 'root_service_io_0002',
  sql: `
CREATE TABLE root_service_technical_receipts(proof_digest TEXT PRIMARY KEY,installation_id TEXT NOT NULL,binding_digest TEXT NOT NULL);
CREATE TRIGGER root_service_technical_retained BEFORE DELETE ON root_service_technical_receipts BEGIN SELECT RAISE(ABORT,'Technical receipts are retained'); END;
`,
}];

const MAX_PROOF_LENGTH = 16_384;
const MAX_PROOF_TTL_MS = 300_000;
const REMOVE_DEADLINE_MS = 10_000;

function intentBinding(
  one: Pick<IServiceTechnicalIntent, 'consumer' | 'publisher' | 'brand' | 'version' | 'grant' | 'expiresAtMs'>,
): string {
  return JSON.stringify([one.consumer, one.publisher, one.brand, one.version, one.grant, one.expiresAtMs]);
}

function attemptBinding(one: IServiceTechnicalAttempt): string {
  return intentBinding({
    consumer: one.consumerOrigin,
    publisher: one.publisherOrigin,
    brand: one.brand,
    version: one.version,
    grant: one.grant,
    expiresAtMs: one.expiresAtMs,
  });
}

function assertIntentBounds(input: IServiceTechnicalIntent, nowMs: number): void {
  const validExpiry = Number.isSafeInteger(input.expiresAtMs)
    && input.expiresAtMs > nowMs
    && input.expiresAtMs <= nowMs + MAX_PROOF_TTL_MS;
  const validOrigins = new URL(input.consumer).origin === input.consumer
    && new URL(input.publisher).origin === input.publisher
    && input.consumer !== input.publisher;
  if (!input.proof.startsWith('msp_') || input.proof.length > MAX_PROOF_LENGTH || !validExpiry || !validOrigins) {
    throw new IdentityError('FORBIDDEN');
  }
}

function matchesInstallation(actual: IInstallation | null, expected: IInstallation): boolean {
  if (!actual) return false;
  return JSON.stringify([actual.id, actual.keyHash, actual.consumer, actual.brand, actual.version, actual.grant, actual.status])
    === JSON.stringify([expected.id, expected.keyHash, expected.consumer, expected.brand, expected.version, expected.grant, expected.status]);
}

/** Private Root protocol, independent of human identity and never delivered to a module. */
export class RootServiceTechnical implements IServiceTechnicalPort {
  private readonly primary: SqlServiceTechnical;

  private readonly now: () => number;

  constructor(private readonly config: IServiceTechnicalConfig) {
    this.now = config.now ?? Date.now;
    this.primary = new SqlServiceTechnical(config.primary, this.now);
  }

  private async record(input: IServiceTechnicalIntent): Promise<IServiceTechnicalAttempt> {
    assertIntentBounds(input, this.now());
    const [consumer, publisher] = await Promise.all([
      this.config.project(input.consumer),
      this.config.project(input.publisher),
    ]);
    if (
      (input.consumer === this.config.origin && consumer?.id !== this.config.projectId)
      || (input.publisher === this.config.origin && publisher?.id !== this.config.projectId)
    ) {
      throw new IdentityError('FORBIDDEN');
    }
    return {
      proofDigest: await ProjectCataloguePolicy.hash(input.proof),
      consumer,
      publisher,
      consumerOrigin: input.consumer,
      publisherOrigin: input.publisher,
      brand: input.brand,
      version: input.version,
      grant: [...input.grant],
      expiresAtMs: input.expiresAtMs,
    };
  }

  async outgoing(input: Omit<IServiceTechnicalIntent, 'expiresAtMs'>): Promise<IServiceTechnicalOutgoing> {
    if (input.consumer !== this.config.origin || !this.config.secret || !input.proof.startsWith('msp_')) {
      throw new IdentityError('FORBIDDEN');
    }
    const proof = await verifyToken(input.proof.slice(4), this.config.secret);
    const validProof = Boolean(
      proof
      && proof.aud === `service-proof:${new URL(input.consumer).hostname.toLowerCase()}`
      && typeof proof.exp === 'number'
      && proof.publisher === input.publisher
      && proof.brand === input.brand
      && proof.version === input.version
      && JSON.stringify(proof.grant) === JSON.stringify(input.grant),
    );
    if (!validProof) throw new IdentityError('FORBIDDEN');
    const intent = await this.record({ ...input, expiresAtMs: (proof!.exp as number) * 1000 });
    if (!intent.consumer) throw new IdentityError('FORBIDDEN');
    await this.primary.begin(intent);
    return {
      finish: () => this.primary.finish(intent),
      uncertain: () => this.primary.uncertain(intent),
    };
  }

  private async resolveIncomingAttempt(input: IServiceTechnicalIntent): Promise<IServiceTechnicalAttempt> {
    if (input.publisher !== this.config.origin) throw new IdentityError('FORBIDDEN');
    const candidate = await this.record(input);
    if (!candidate.publisher) throw new IdentityError('FORBIDDEN');
    const existing = await this.primary.find(candidate.proofDigest);
    if (existing) {
      const sameActors = JSON.stringify(existing.consumer) === JSON.stringify(candidate.consumer)
        && JSON.stringify(existing.publisher) === JSON.stringify(candidate.publisher);
      if (attemptBinding(existing) !== intentBinding(input) || !sameActors || existing.publisher?.id !== this.config.projectId) {
        throw new IdentityError('FORBIDDEN');
      }
      return existing;
    }
    if (candidate.consumer) throw new IdentityError('FORBIDDEN');
    await this.primary.begin(candidate);
    return candidate;
  }

  private async commitIncomingCreate(selected: IServiceTechnicalAttempt, installation: IInstallation): Promise<void> {
    try {
      if (
        installation.consumer !== selected.consumerOrigin
        || installation.brand !== selected.brand
        || installation.version !== selected.version
        || JSON.stringify(installation.grant) !== JSON.stringify(selected.grant)
        || installation.status !== 'active'
      ) {
        throw new IdentityError('FORBIDDEN');
      }
      const digest = await ProjectCataloguePolicy.hash(
        JSON.stringify([attemptBinding(selected), installation.id, installation.keyHash]),
      );
      let activeLease: IProjectIoLease | null = null;
      const internal: ISqlDatabase = {
        prepare: (sql) => this.config.internal.prepare(sql),
        batch: (statements) => {
          const lease = activeLease;
          if (!lease) throw new IdentityError('FORBIDDEN');
          lease.checkpoint();
          return this.config.internal.batch([
            this.config.internal.prepare(
              `INSERT INTO root_service_technical_receipts(proof_digest,installation_id,binding_digest) SELECT ?,?,? WHERE ?>${PROJECT_IO_SQL_NOW}`,
            ).bind(selected.proofDigest, installation.id, digest, lease.deadlineMs),
            this.config.internal.prepare('INSERT INTO root_service_io_assert(required) SELECT NULL WHERE changes()<>1'),
            ...statements,
          ]);
        },
      };
      const installations = new GuardedServiceInstallations(internal, {
        step: async (_digest, send) => {
          activeLease = await this.primary.lease(selected);
          return send(activeLease);
        },
      });
      await installations.create(installation);
      await this.primary.publisherDone(selected, installation.id);
      if (!selected.consumer) await this.primary.finish(selected);
    } catch (error) {
      await this.primary.uncertain(selected);
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async incoming(input: IServiceTechnicalIntent): Promise<IServiceTechnicalIncoming> {
    const selected = await this.resolveIncomingAttempt(input);
    await this.primary.claim(selected);
    let used = false;
    const consume = (): void => {
      if (used) throw new IdentityError('FORBIDDEN');
      used = true;
    };
    return {
      uncertain: () => this.primary.uncertain(selected),
      refuse: async () => {
        consume();
        await this.primary.publisherDone(selected, null);
        if (!selected.consumer) await this.primary.finish(selected);
      },
      create: async (installation) => {
        consume();
        await this.commitIncomingCreate(selected, installation);
      },
    };
  }

  async remove(installation: IInstallation): Promise<void> {
    const deadline = this.now() + REMOVE_DEADLINE_MS;
    const publisher = await this.config.project(this.config.origin);
    if (!publisher || publisher.id !== this.config.projectId) throw new IdentityError('FORBIDDEN');
    const proofDigest = await ProjectCataloguePolicy.hash(
      JSON.stringify(['remove', publisher, installation.id, installation.keyHash, installation.status, crypto.randomUUID()]),
    );
    const intent: IServiceTechnicalAttempt = {
      proofDigest,
      consumer: null,
      publisher,
      consumerOrigin: installation.consumer,
      publisherOrigin: this.config.origin,
      brand: installation.brand,
      version: installation.version,
      grant: installation.grant,
      expiresAtMs: deadline,
    };
    await this.primary.begin(intent);
    await this.primary.claim(intent);
    const repository = new GuardedServiceInstallations(this.config.internal, {
      step: async (_digest, send) => send(await this.primary.lease(intent)),
    });
    try {
      const actual = await repository.byId(installation.id);
      if (!matchesInstallation(actual, installation)) throw new IdentityError('FORBIDDEN');
      await repository.setStatus(installation.id, 'removed');
      await this.primary.publisherDone(intent, installation.id);
      await this.primary.finish(intent);
    } catch (error) {
      await this.primary.uncertain(intent);
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
