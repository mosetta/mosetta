import { IdentityError } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import { RESOURCE_SQL_NOW, RESOURCE_CATALOGUE_TRANSITION_GUARD } from '../resources/reserveSql';
export interface IServiceTechnicalProject { readonly id: string; readonly sourceKey: string; readonly generation: number }
export interface IServiceTechnicalAttempt {
  readonly proofDigest: string;
  readonly consumer: IServiceTechnicalProject | null;
  readonly publisher: IServiceTechnicalProject | null;
  readonly consumerOrigin: string;
  readonly publisherOrigin: string;
  readonly brand: string;
  readonly version: string;
  readonly grant: readonly string[];
  readonly expiresAtMs: number;
}
interface IRow {
  proof_digest: string; consumer_project_id: string | null; consumer_source_key: string | null; consumer_generation: number | null;
  publisher_project_id: string | null; publisher_source_key: string | null; publisher_generation: number | null;
  consumer_origin: string; publisher_origin: string; brand: string; version: string; grant_json: string; expires_at_ms: number;
  state: string; publisher_state: string; installation_id: string | null;
}
const sourceFence = (side: 'consumer' | 'publisher')=>`(a.${side}_project_id IS NULL OR EXISTS(SELECT 1 FROM projects p JOIN project_resource_catalogues c ON c.project_id=p.id WHERE p.id=a.${side}_project_id AND p.status='active' AND p.ready=1 AND c.source_key=a.${side}_source_key AND c.source_generation=a.${side}_generation ${RESOURCE_CATALOGUE_TRANSITION_GUARD}))`;
/** Both local sides participate in the same primary latch. Expiry never unlocks unknown I/O. */
export const SERVICE_TECHNICAL_PENDING_GUARD = ' AND NOT EXISTS(SELECT 1 FROM service_technical_attempts t WHERE (t.consumer_project_id=p.id OR t.publisher_project_id=p.id) AND t.state<>\'completed\')';
const projectBindValues = (project: IServiceTechnicalProject | null): readonly (string | number | null)[] => [
  project?.id ?? null,
  project?.id ?? null,
  project?.sourceKey ?? null,
  project?.generation ?? null,
];

const values = (a: IServiceTechnicalAttempt): readonly unknown[] => [
  a.proofDigest,
  a.consumer?.id ?? null,
  a.consumer?.sourceKey ?? null,
  a.consumer?.generation ?? null,
  a.publisher?.id ?? null,
  a.publisher?.sourceKey ?? null,
  a.publisher?.generation ?? null,
  a.consumerOrigin,
  a.publisherOrigin,
  a.brand,
  a.version,
  JSON.stringify(a.grant),
  a.expiresAtMs,
];
const tuple = (a: IServiceTechnicalAttempt): string => JSON.stringify([a.consumer, a.publisher, a.consumerOrigin, a.publisherOrigin, a.brand, a.version, a.grant, a.expiresAtMs]);
/** No JWT/proof kind is invented: caller verified the original msp before entering this private port. */
export class SqlServiceTechnical {
  constructor(private readonly db: ISqlDatabase, private readonly now: () => number = Date.now) {}

  private checkpoint(a: IServiceTechnicalAttempt, started: number, deadline: number): void {
    const at = this.now(); if (!Number.isSafeInteger(at) || at < started || at >= Math.min(a.expiresAtMs, deadline)) throw new IdentityError('FORBIDDEN');
  }

  async begin(a: IServiceTechnicalAttempt): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(a.proofDigest) || (!a.consumer && !a.publisher) || !Number.isSafeInteger(a.expiresAtMs)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const started = this.now();
    this.checkpoint(a, started, a.expiresAtMs);
    const sql = `INSERT INTO service_technical_attempts(proof_digest,consumer_project_id,consumer_source_key,consumer_generation,publisher_project_id,publisher_source_key,publisher_generation,consumer_origin,publisher_origin,brand,version,grant_json,expires_at_ms,state,publisher_state)
SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,'active','none' WHERE ?>${RESOURCE_SQL_NOW}
AND (? IS NULL OR EXISTS(SELECT 1 FROM projects p JOIN project_resource_catalogues c ON c.project_id=p.id WHERE p.id=? AND p.status='active' AND p.ready=1 AND c.source_key=? AND c.source_generation=? ${RESOURCE_CATALOGUE_TRANSITION_GUARD}))
AND (? IS NULL OR EXISTS(SELECT 1 FROM projects p JOIN project_resource_catalogues c ON c.project_id=p.id WHERE p.id=? AND p.status='active' AND p.ready=1 AND c.source_key=? AND c.source_generation=? ${RESOURCE_CATALOGUE_TRANSITION_GUARD}))
ON CONFLICT(proof_digest) DO NOTHING`;
    let changes: number | undefined;
    try {
      const bindValues = [...values(a), a.expiresAtMs, ...projectBindValues(a.consumer), ...projectBindValues(a.publisher)];
      changes = (await this.db.prepare(sql).bind(...bindValues).run()).meta.changes;
    } catch {
      await this.uncertain(a);
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    if (changes !== 1) throw new IdentityError('FORBIDDEN');
    try {
      this.checkpoint(a, started, a.expiresAtMs);
    } catch (error) {
      await this.uncertain(a);
      throw error;
    }
  }

  async find(proofDigest: string): Promise<IServiceTechnicalAttempt | null> {
    const row = await this.db.prepare('SELECT * FROM service_technical_attempts WHERE proof_digest=?').bind(proofDigest).first<IRow>();
    if (!row) return null;
    return { proofDigest: row.proof_digest, consumer: row.consumer_project_id ? { id: row.consumer_project_id, sourceKey: row.consumer_source_key!, generation: row.consumer_generation! } : null,
      publisher: row.publisher_project_id ? { id: row.publisher_project_id, sourceKey: row.publisher_source_key!, generation: row.publisher_generation! } : null,
      consumerOrigin: row.consumer_origin, publisherOrigin: row.publisher_origin, brand: row.brand, version: row.version, grant: JSON.parse(row.grant_json) as string[], expiresAtMs: row.expires_at_ms };
  }

  async claim(a: IServiceTechnicalAttempt): Promise<void> {
    const lease = await this.lease(a, false); let changes: number | undefined;
    try {
      changes = (await this.db.prepare(`UPDATE service_technical_attempts AS a SET publisher_state='claimed' WHERE proof_digest=? AND state='active' AND publisher_state='none' AND expires_at_ms>${RESOURCE_SQL_NOW} AND ${sourceFence('consumer')} AND ${sourceFence('publisher')}`)
        .bind(a.proofDigest).run()).meta.changes;
    } catch {
      await this.uncertain(a); throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    if (changes !== 1) throw new IdentityError('FORBIDDEN');
    try {
      lease.checkpoint();
    } catch (error) {
      await this.uncertain(a); throw error;
    }
  }

  async lease(a: IServiceTechnicalAttempt, claimed = true): Promise<{ readonly deadlineMs: number; checkpoint(): void }> {
    const started = this.now(), deadlineMs = Math.min(a.expiresAtMs, started + 10000); this.checkpoint(a, started, deadlineMs);
    const row = await this.db.prepare(`SELECT * FROM service_technical_attempts a WHERE proof_digest=? AND state='active' AND (?=0 OR publisher_state='claimed') AND expires_at_ms>${RESOURCE_SQL_NOW} AND ${sourceFence('consumer')} AND ${sourceFence('publisher')}`)
      .bind(a.proofDigest, claimed ? 1 : 0).first<IRow>();
    if (!row || tuple(a) !== JSON.stringify([row.consumer_project_id ? { id: row.consumer_project_id, sourceKey: row.consumer_source_key, generation: row.consumer_generation } : null, row.publisher_project_id ? { id: row.publisher_project_id, sourceKey: row.publisher_source_key, generation: row.publisher_generation } : null, row.consumer_origin, row.publisher_origin, row.brand, row.version, JSON.parse(row.grant_json), row.expires_at_ms])) throw new IdentityError('FORBIDDEN');
    const checkpoint = ()=>this.checkpoint(a, started, deadlineMs); checkpoint(); return { deadlineMs, checkpoint };
  }

  async publisherDone(a: IServiceTechnicalAttempt, installationId: string | null): Promise<void> {
    const result = await this.db.prepare('UPDATE service_technical_attempts SET publisher_state=\'completed\',installation_id=? WHERE proof_digest=? AND state=\'active\' AND publisher_state=\'claimed\'').bind(installationId, a.proofDigest).run();
    if (result.meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
  }

  async finish(a: IServiceTechnicalAttempt): Promise<void> {
    const result = await this.db.prepare('UPDATE service_technical_attempts SET state=\'completed\' WHERE proof_digest=? AND state=\'active\' AND (publisher_project_id IS NULL OR publisher_state=\'completed\')').bind(a.proofDigest).run();
    if (result.meta.changes !== 1) throw new IdentityError('IDENTITY_UNAVAILABLE');
  }

  async uncertain(a: IServiceTechnicalAttempt): Promise<void> {
    try {
      await this.db.prepare('UPDATE service_technical_attempts SET state=\'uncertain\',publisher_state=CASE WHEN publisher_state=\'claimed\' THEN \'uncertain\' ELSE publisher_state END WHERE proof_digest=? AND state=\'active\'').bind(a.proofDigest).run();
    } catch {
      // safe: never infer rollback or unlock from a missing reply
    }
  }
}
