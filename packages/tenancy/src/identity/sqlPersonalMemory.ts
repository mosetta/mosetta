import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { ISqlDatabase } from '../sql';
import { ROOT_SOURCE_POLICY_GUARD, rootSourceGuardValues } from './sqlSourcePolicies';
import type { IRootSourcePolicySeal } from './sqlSourcePolicies';

/** The signature was verified by Root; these selectors never come from module input. */
export interface IPersonalSqlActor {
  readonly projectId: string;
  readonly personId: string;
  readonly sessionId: string;
  readonly expiresAtMs: number;
  readonly sourcePolicy: IRootSourcePolicySeal;
}
export interface IPersonalSqlOperation { readonly id: string; readonly digest: string }
export type TPersonalSqlIo = <T>(operation: () => Promise<T>) => Promise<T>;
export interface IPersonalSqlHead { readonly id: string; readonly title: string; readonly updatedAt: string }
export interface IPersonalSqlState { readonly items: readonly unknown[]; readonly history: readonly unknown[] }

// Wall-clock time is read inside the primary SQL statement, after any queued transport work.
const SQL_NOW_MS = 'CAST(unixepoch(\'subsec\') * 1000 AS INTEGER)';
const ACTOR_GUARD = `EXISTS(SELECT 1 FROM identity_sessions s WHERE s.id=? AND s.person_id=? AND s.kind='session'
  AND s.grant_id IS NULL AND s.revoked_at IS NULL AND s.expires_at*1000>${SQL_NOW_MS}) AND ?>${SQL_NOW_MS}
  AND ${ROOT_SOURCE_POLICY_GUARD}`;

/** Atomic primary rows and result ledger. Unknown SQL replies never cause an automatic retry. */
export class SqlPersonalMemory {
  private readonly db: ISqlDatabase;

  private readonly actor: IPersonalSqlActor;

  private readonly io: TPersonalSqlIo;

  private readonly operation: IPersonalSqlOperation;

  constructor(
    ...args: [db: ISqlDatabase, actor: IPersonalSqlActor, io: TPersonalSqlIo, operation: IPersonalSqlOperation]
  ) {
    const [db, actor, io, operation] = args;
    this.db = db;
    this.actor = actor;
    this.io = io;
    this.operation = operation;
  }

  private guard(): readonly unknown[] {
    return [this.actor.sessionId, this.actor.personId, this.actor.expiresAtMs, ...rootSourceGuardValues('personal', this.actor.sourcePolicy)];
  }

  private async read<T>(query: string, values: readonly unknown[]): Promise<T[]> {
    try {
      // Each primary primitive gets its own fresh same-credential guard.
      if (!await this.io(() => this.db.prepare(`SELECT 1 AS ok WHERE ${ACTOR_GUARD}`).bind(...this.guard()).first())) throw new IdentityError('FORBIDDEN');
      const { results } = await this.io(() => this.db.prepare(query + ` AND ${ACTOR_GUARD}`).bind(...values, ...this.guard()).all<T>());
      return results;
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async listConversations(): Promise<IPersonalSqlHead[]> {
    const rows = await this.read<{ conversation_id: string; title: string; updated_at: string; operation_id: string }>(
      'SELECT conversation_id,title,updated_at,operation_id FROM personal_memory_conversations WHERE project_id=? AND person_id=?', [this.actor.projectId, this.actor.personId]);
    return rows.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.operation_id.localeCompare(a.operation_id) || a.conversation_id.localeCompare(b.conversation_id))
      .map((row) => ({ id: row.conversation_id, title: row.title, updatedAt: row.updated_at }));
  }

  async readConversation(id: string): Promise<(IPersonalSqlHead & { state: IPersonalSqlState }) | null> {
    const rows = await this.read<{ conversation_id: string; title: string; updated_at: string; state_json: string }>(
      'SELECT conversation_id,title,updated_at,state_json FROM personal_memory_conversations WHERE project_id=? AND person_id=? AND conversation_id=?', [this.actor.projectId, this.actor.personId, id]);
    const row = rows[0];
    return row ? { id: row.conversation_id, title: row.title, updatedAt: row.updated_at, state: JSON.parse(row.state_json) as IPersonalSqlState } : null;
  }

  private async mutate<T>(command: 'keep' | 'remove' | 'take', request: object): Promise<T> {
    const requestJson = JSON.stringify(request);
    const expected = await ProjectCataloguePolicy.hash(JSON.stringify([command, requestJson]));
    if (expected !== this.operation.digest) throw new IdentityError('INVALID_REQUEST');
    try {
      await this.io(() => this.db.prepare(`INSERT INTO personal_memory_operations
        (operation_id,project_id,person_id,command,request_digest,request_json,at)
        SELECT ?,?,?,?,?,?,? WHERE ${ACTOR_GUARD} ON CONFLICT(operation_id) DO NOTHING`)
        .bind(this.operation.id, this.actor.projectId, this.actor.personId, command, expected, requestJson, new Date().toISOString(), ...this.guard()).run());
      const rows = await this.read<{ response_json: string; request_digest: string }>(
        'SELECT response_json,request_digest FROM personal_memory_operations WHERE operation_id=? AND project_id=? AND person_id=?',
        [this.operation.id, this.actor.projectId, this.actor.personId]);
      if (!rows[0]) throw new IdentityError('FORBIDDEN');
      if (rows[0].request_digest !== expected) throw new IdentityError('INVALID_REQUEST');
      return JSON.parse(rows[0].response_json) as T;
    } catch (error) {
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }

  async keepConversation(id: string, title: string, state: IPersonalSqlState): Promise<{ readonly ok: true; readonly conversations: IPersonalSqlHead[] }> {
    const conversations = await this.mutate<IPersonalSqlHead[]>('keep', { id, title, state });
    return { ok: true as const, conversations };
  }

  removeConversation(id: string): Promise<IPersonalSqlHead[]> {
    return this.mutate('remove', { id });
  }

  takeTask(): Promise<{ task: string; from: string | null } | null> {
    return this.mutate('take', {});
  }
}
