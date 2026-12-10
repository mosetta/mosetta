import type { IStoreConnector } from '@mosetta/stores';
import { SqlRegistry } from '@mosetta/tenancy';
import type { IProjectRecord, ISqlDatabase } from '@mosetta/tenancy';
import { createProjectMapReader, handleInternalSymbolicate } from '../host/hostSymbolication';

/** Binds `POST /v1/internal/symbolicate` to the API gateway's registry and private code store. */
export async function handleApiInternalSymbolicate(
  request: Request,
  codeIo: {
    readonly database: ISqlDatabase;
    readonly storeFetch?: typeof fetch;
    readonly providers: (project: IProjectRecord) => readonly IStoreConnector[];
  },
  secret: string | undefined,
): Promise<Response> {
  const registry = new SqlRegistry(codeIo.database);
  return await handleInternalSymbolicate(request, {
    secret,
    readProjectMap: async (projectId, artifactMapKey) => {
      const project = (await registry.byId(projectId)) ?? (await registry.bySubdomain(projectId));
      if (!project) return null;
      return await createProjectMapReader(codeIo.providers(project), codeIo.storeFetch)(artifactMapKey);
    },
  });
}
