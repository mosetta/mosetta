import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IProjectIoOperation, IProjectRecord, ISqlDatabase, SqlProjectIo } from '@mosetta/tenancy';
import type { IServiceConnection, IServicesComposition } from './protocol';

/** Configuration for `GuardedServiceComposition`. */
export interface IGuardedServiceCompositionOptions {
  readonly db: ISqlDatabase;
  readonly operation: IProjectIoOperation;
  readonly executor: SqlProjectIo;
  readonly handle: object;
  readonly publisher: (origin: string) => Promise<IProjectRecord | null>;
  readonly transitioned: (previous: number, next: number) => void;
  readonly defaults?: ReadonlySet<string>;
}

/** Actual affected-project configuration mutation; no application SQL or HTTP metadata enters it. */
export class GuardedServiceComposition implements IServicesComposition {
  private readonly db: ISqlDatabase;

  private readonly operation: IProjectIoOperation;

  private readonly executor: SqlProjectIo;

  private readonly handle: object;

  private readonly publisher: (origin: string) => Promise<IProjectRecord | null>;

  private readonly transitioned: (previous: number, next: number) => void;

  private readonly defaults?: ReadonlySet<string>;

  constructor(options: IGuardedServiceCompositionOptions) {
    this.db = options.db;
    this.operation = options.operation;
    this.executor = options.executor;
    this.handle = options.handle;
    this.publisher = options.publisher;
    this.transitioned = options.transitioned;
    this.defaults = options.defaults;
  }

  async attach(connection: IServiceConnection): Promise<boolean> {
    if (this.defaults && !this.defaults.has(`${connection.brand}\n${connection.publisher}`)) {
      throw new IdentityError('FORBIDDEN');
    }
    const publisher = await this.publisher(connection.publisher);
    if (!publisher || publisher.status !== 'active' || publisher.ready !== true) {
      throw new IdentityError('FORBIDDEN');
    }
    const digest = await ProjectCataloguePolicy.hash(
      JSON.stringify(['service.attach', connection.brand, connection.publisher, publisher.id]),
    );
    const step = crypto.randomUUID();
    await this.executor.commit(this.handle, step, digest, () => [
      this.db.prepare(
        'INSERT INTO palette_attachments(project_id,brand,attached_at,served_by) SELECT ?,t.brand,?,? FROM tile_palettes t JOIN projects publisher ON publisher.id=t.project_id '
        + 'WHERE t.brand=? AND t.project_id=? AND t.project_id<>? AND publisher.status=\'active\' AND publisher.ready=1 '
        + 'ON CONFLICT(project_id,brand) DO UPDATE SET served_by=excluded.served_by WHERE palette_attachments.served_by IS NOT excluded.served_by',
      ).bind(
        this.operation.target.projectId,
        connection.at,
        connection.publisher,
        connection.brand,
        publisher.id,
        this.operation.target.projectId,
      ),
      this.db.prepare(
        'INSERT INTO project_io_assert(required) SELECT NULL WHERE changes()<>1 AND NOT EXISTS(SELECT 1 FROM palette_attachments WHERE project_id=? AND brand=? AND served_by=?)',
      ).bind(this.operation.target.projectId, connection.brand, connection.publisher),
      ...this.receipt(step),
    ]);
    await this.record(step);
    return true;
  }

  async detach(brand: string): Promise<void> {
    if (this.defaults) throw new IdentityError('FORBIDDEN');
    const digest = await ProjectCataloguePolicy.hash(JSON.stringify(['service.detach', brand]));
    const step = crypto.randomUUID();
    await this.executor.commit(this.handle, step, digest, () => [
      this.db.prepare('DELETE FROM palette_attachments WHERE project_id=? AND brand=? AND served_by IS NOT NULL')
        .bind(this.operation.target.projectId, brand),
      ...this.receipt(step),
    ]);
    await this.record(step);
  }

  private receipt(step: string): ReturnType<ISqlDatabase['prepare']>[] {
    const { projectId, sourceKey, sourceGeneration } = this.operation.target;
    return [
      this.db.prepare(
        'INSERT INTO project_io_configuration_steps(operation_id,step_id,previous_generation,next_generation) '
        + 'SELECT ?,?,?,source_generation FROM project_resource_catalogues WHERE project_id=? AND source_key=? AND source_generation IN(?,?+1)',
      ).bind(this.operation.id, step, sourceGeneration, projectId, sourceKey, sourceGeneration, sourceGeneration),
      this.db.prepare('INSERT INTO project_io_assert(required) SELECT NULL WHERE changes()<>1'),
    ];
  }

  private async record(step: string): Promise<void> {
    const row = await this.db
      .prepare('SELECT previous_generation,next_generation FROM project_io_configuration_steps WHERE operation_id=? AND step_id=?')
      .bind(this.operation.id, step)
      .first<{ previous_generation: number; next_generation: number }>();
    if (!row || row.previous_generation !== this.operation.target.sourceGeneration) {
      throw new IdentityError('FORBIDDEN');
    }
    this.transitioned(row.previous_generation, row.next_generation);
  }
}
