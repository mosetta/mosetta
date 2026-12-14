import type { IStoreConnector } from '@mosetta/stores';
import { SqlRegistry } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import { createProjectMapReader, readSourceMap } from '../host/sourceMaps';

/** Binds `GET /v1/internal/source-map` to the API gateway's registry and private code store. */
export async function handleApiSourceMap(
  request: Request,
  codeIo: {
    readonly database: ISqlDatabase;
    readonly storeFetch?: typeof fetch;
    readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  },
  secret: string | undefined,
): Promise<Response> {
  const registry = new SqlRegistry(codeIo.database);
  return await readSourceMap(request, {
    secret,
    readProjectMap: async (projectId, artifactMapKey) => {
      const project = await registry.byId(projectId);
      if (!project || project.status !== 'active' || !project.ready) return null;
      return await createProjectMapReader(codeIo.providers(project), codeIo.storeFetch)(artifactMapKey);
    },
  });
}
