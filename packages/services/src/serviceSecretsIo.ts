import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { HOST_HELD_SCOPE } from '@mosetta/server/secrets';
import type { ISecretEntry, ISecretsStore } from '@mosetta/server/secrets';
import type { IProjectIoOperation, ISqlDatabase, SqlProjectIo } from '@mosetta/tenancy';

const SERVICE_SECRET_NAME_RE = /^(?:SERVICE_[A-Z0-9_]{1,54}|NO_SERVICE_[A-Z0-9_]{1,53})$/;
const SEALED_VALUE_RE = /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Configuration for `GuardedServiceSecrets`. */
export interface IGuardedServiceSecretsOptions {
  readonly db: ISqlDatabase;
  readonly underlying: ISecretsStore;
  readonly operation: IProjectIoOperation;
  readonly executor: SqlProjectIo;
  readonly handle: object;
  readonly defaults?: ReadonlySet<string>;
}

/** Root-only sealed entries. This adapter cannot write a module's setting/secret scope. */
export class GuardedServiceSecrets implements ISecretsStore {
  private readonly observed = new Map<string, string | null>();

  private readonly db: ISqlDatabase;

  private readonly underlying: ISecretsStore;

  private readonly operation: IProjectIoOperation;

  private readonly executor: SqlProjectIo;

  private readonly handle: object;

  private readonly defaults?: ReadonlySet<string>;

  constructor(options: IGuardedServiceSecretsOptions) {
    this.db = options.db;
    this.underlying = options.underlying;
    this.operation = options.operation;
    this.executor = options.executor;
    this.handle = options.handle;
    this.defaults = options.defaults;
  }

  private assertSelected(projectId: string, scope: string, name: string): void {
    if (projectId !== this.operation.target.projectId || scope !== HOST_HELD_SCOPE || !SERVICE_SECRET_NAME_RE.test(name)) {
      throw new IdentityError('FORBIDDEN');
    }
  }

  private remember(entries: readonly ISecretEntry[]): void {
    for (const entry of entries) {
      if (entry.scope === HOST_HELD_SCOPE) this.observed.set(entry.name, entry.value);
    }
  }

  async list(projectId: string): Promise<ISecretEntry[]> {
    if (projectId !== this.operation.target.projectId) throw new IdentityError('FORBIDDEN');
    const found = await this.underlying.list(projectId);
    this.remember(found);
    return found;
  }

  async lookup(projectId: string, name: string, scopes: readonly string[]): Promise<ISecretEntry[]> {
    this.assertSelected(projectId, HOST_HELD_SCOPE, name);
    if (scopes.some((one) => one !== HOST_HELD_SCOPE)) throw new IdentityError('FORBIDDEN');
    const found = await this.underlying.lookup(projectId, name, scopes);
    this.remember(found);
    if (!found.length) this.observed.set(name, null);
    return found;
  }

  private async expected(projectId: string, name: string): Promise<string | null> {
    if (!this.observed.has(name)) {
      const row = await this.db
        .prepare('SELECT value FROM project_secrets WHERE project_id=? AND scope=? AND name=?')
        .bind(projectId, HOST_HELD_SCOPE, name)
        .first<{ value: string }>();
      this.observed.set(name, row?.value ?? null);
    }
    return this.observed.get(name)!;
  }

  async put(projectId: string, entry: ISecretEntry): Promise<void> {
    this.assertSelected(projectId, entry.scope, entry.name);
    if (this.defaults && !this.defaults.has(entry.name)) throw new IdentityError('FORBIDDEN');
    if (!entry.secret || !SEALED_VALUE_RE.test(entry.value)) throw new IdentityError('INVALID_REQUEST');
    const expected = await this.expected(projectId, entry.name);
    const digest = await ProjectCataloguePolicy.hash(JSON.stringify(['service.secret.put', projectId, entry, expected]));
    await this.executor.commit(this.handle, crypto.randomUUID(), digest, () => [
      this.db.prepare(
        'INSERT INTO project_secrets(project_id,scope,name,value,is_secret,key_version,updated_at,updated_by) '
        + 'SELECT ?,?,?,?,?,?,?,? WHERE (?=0 OR NOT EXISTS(SELECT 1 FROM project_secrets declined WHERE declined.project_id=? AND declined.scope=? AND declined.name=?)) AND ((? IS NULL AND NOT EXISTS(SELECT 1 FROM project_secrets WHERE project_id=? AND scope=? AND name=?)) '
        + 'OR EXISTS(SELECT 1 FROM project_secrets WHERE project_id=? AND scope=? AND name=? AND value=?)) '
        + 'ON CONFLICT(project_id,scope,name) DO UPDATE SET value=excluded.value,is_secret=excluded.is_secret,key_version=excluded.key_version,updated_at=excluded.updated_at,updated_by=excluded.updated_by WHERE project_secrets.value IS ?',
      ).bind(
        projectId,
        entry.scope,
        entry.name,
        entry.value,
        1,
        entry.keyVersion,
        entry.updatedAt,
        entry.updatedBy,
        this.defaults ? 1 : 0,
        projectId,
        HOST_HELD_SCOPE,
        `NO_${entry.name}`,
        expected,
        projectId,
        entry.scope,
        entry.name,
        projectId,
        entry.scope,
        entry.name,
        expected,
        expected,
      ),
      this.db.prepare('INSERT INTO project_io_assert(required) SELECT NULL WHERE changes()<>1'),
    ]);
    this.observed.set(entry.name, entry.value);
  }

  async remove(projectId: string, scope: string, name: string): Promise<boolean> {
    this.assertSelected(projectId, scope, name);
    if (this.defaults) throw new IdentityError('FORBIDDEN');
    const expected = await this.expected(projectId, name);
    const digest = await ProjectCataloguePolicy.hash(JSON.stringify(['service.secret.remove', projectId, name, expected]));
    await this.executor.commit(this.handle, crypto.randomUUID(), digest, () => [
      this.db.prepare('DELETE FROM project_secrets WHERE project_id=? AND scope=? AND name=? AND value IS ?')
        .bind(projectId, scope, name, expected),
      this.db.prepare(
        'INSERT INTO project_io_assert(required) SELECT NULL WHERE (? IS NOT NULL AND changes()<>1) OR (? IS NULL AND EXISTS(SELECT 1 FROM project_secrets WHERE project_id=? AND scope=? AND name=?))',
      ).bind(expected, expected, projectId, scope, name),
    ]);
    this.observed.set(name, null);
    return expected !== null;
  }
}
