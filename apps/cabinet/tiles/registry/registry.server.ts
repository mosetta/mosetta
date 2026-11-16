// THE REGISTRY'S KEEPING, as the cabinet project's own code (ADR-0087): the platform's registry —
// projects, members, tokens, secrets, resources, journal — is this project's database, the one the
// Worker reads too. `importRegistry` fills it once from the registry's former home: the schema's
// steps by name (what the Worker applies as well, so none runs twice), then the rows as the export
// wrote them. For whoever may operate the platform from its cabinet (`cabinet.operate`) — its owners.
import { ProjectAccess } from '@mosetta/server-action/access';
import { CABINET_OPERATE } from '../site/siteCommon';
import {
  DATABASE_TOKEN,
  defineServerSide,
  DiInject,
  DiServerAction,
  ICreateSchema,
  ServerAction,
} from '@mosetta/server-action/server';
import type { IDatabase, IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { importRegistryToken } from './registryCommon';
import type { IImportRegistryAnswer, IImportRegistryInput } from './registryCommon';

@DiServerAction(importRegistryToken, { description: 'Fills the registry database from an export of its former home: the schema\'s steps, then the rows' })
class ImportRegistryAction extends ServerAction<IImportRegistryInput, IImportRegistryAnswer> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
  ) {
    super();
  }

  authorize({ caller, request }: IServerActionAccess<IImportRegistryInput>) {
    // an operator's action: for whoever may operate the platform from its cabinet — its owners
    return (ProjectAccess.of(request)?.can(caller, CABINET_OPERATE, '*') ?? false);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      migrations: builder.array(builder.object({ name: builder.string().min(1), sql: builder.string() })),
      statements: builder.array(builder.string().min(1)),
    });
  }

  async action({ input }: IServerActionPayload<IImportRegistryInput>): Promise<IImportRegistryAnswer> {
    const { applied } = await this.db.migrate(input.migrations);
    if (!input.statements.length) return { applied, rows: 0 };
    // one transaction: a row that will not go in (a key taken) takes every other with it
    const written = await this.db.batch(input.statements.map((sql) => this.db.prepare(sql)));
    return { applied, rows: written.reduce((sum, r) => sum + r.meta.changes, 0) };
  }
}

export default defineServerSide({ services: [ImportRegistryAction] });
